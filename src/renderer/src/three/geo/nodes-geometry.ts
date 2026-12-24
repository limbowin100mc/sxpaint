// Where geometry comes from, what is known about each of its parts, and the
// steps that work on any geometry: moving, joining, picking apart, storing
// values, and looking other geometry up.

import { Matrix4, Quaternion, Vector3 } from 'three'
import {
  adapt, bounds, castData, compAttrs, count, curveOfPoint, curveStartsOf, domainSize, edgesOf, facesAt, islandsOf, joinSets, keepCurves, keepParts, meshPoints, movedMesh, pickInstances, pickPoints, startsOf, tidy, transformSet, trianglesOf, WIDTH, withAttr,
  type Attr, type Comp, type Domain, type GeoInstances, type GeoPoints, type GeoSet, type NumKind
} from './data'
import { attrField, constant, ctxOf, define, FIELDS, run, runAll, type Call, type Ctx, type FieldFn, type NumVal, type Outs, type Raw } from './eval'
import { choose, compsWith, dataKind, DOMAINS, geo, int, num, obj, onDomain, picks, rot, setAttr, single, tick, txt, typed, vec, words, yes, col, overMeshes } from './kit'
import { castRay, edgeAngles, faceAreas, hullMesh, insideOf, nearestOn, treeOf, valuesAt, weightsAt, weld, boxMesh } from './mesh'
import { framesOf, lengthsOf, lineOf } from './curve'
import type { GeoDef } from './eval'
import { lookId } from './looks'

const I = 'Inputs', F = 'Parts of the geometry', G = 'Geometry', A = 'Stored values', S = 'Look things up', L = 'Groups and loops'

// ── The graph's own ends, groups and loops ──

const end = (d: Pick<GeoDef, 'type' | 'label' | 'note'> & Partial<GeoDef>): void => define({ group: L, inputs: [], outputs: [], params: [], run: () => ({}), ...d })
end({ type: 'group_input', label: 'Inputs', note: 'What the graph is given: the object\'s own shape, and the sliders you add.' })
end({ type: 'group_output', label: 'Result', note: 'What the graph gives back.' })
end({ type: 'reroute', label: 'Bend', note: 'A bend in a wire.', inputs: [num('in', '')], outputs: [num('out', '')] })
end({ type: 'group', label: 'Group', note: 'Runs a group of nodes as one.', body: 'group' })
end({
  type: 'repeat', label: 'Repeat', note: 'Runs a group again and again: what comes out goes back in through the input of the same name.', body: 'repeat',
  inputs: [single(int('times', 'Times', 4, { min: 0, max: 10000 }))], run: (c) => c.repeat(c.int('times'))
})
end({
  type: 'simulate', label: 'Simulate', note: 'Runs a group once every frame, from the last frame\'s result: growth, falling, swarms.', body: 'simulate',
  inputs: [single(int('start', 'From frame', 0, { min: 0 }))], stamp: (c) => `${c.time}@${c.env.fps}`, run: (c) => c.simulate(c.int('start'))
})
end({
  type: 'for_each', label: 'For each', note: 'Runs a group once for every face, piece, curve, point or copy (its Element), and joins the results.', body: 'each',
  inputs: [geo('geometry')], params: [choose('over', 'Each', 'island', [['face', 'Face'], ['island', 'Separate piece'], ['curve', 'Curve'], ['point', 'Point'], ['instance', 'Copy']])], run: (c) => c.forEach(c.p('over'))
})

// ── Inputs ──

const plain = (type: string, label: string, s: Parameters<typeof single>[0], note: string): void =>
  define({ type, label, group: I, note, params: [], inputs: [single({ ...s, name: 'value', label })], outputs: [{ ...s, name: 'value', label }], run: (c) => ({ value: c.val('value') }) })
plain('value', 'Number', num('value', ''), 'One number to use in several places.')
plain('integer', 'Whole number', int('value', ''), 'One whole number to use in several places.')
plain('boolean', 'Yes or no', yes('value', ''), 'A tick box to use in several places.')
plain('vector', 'Vector', vec('value', ''), 'Three numbers: x right, y up, z toward you.')
plain('rotation', 'Turn', rot('value', ''), 'A turn, in degrees about x, y and z.')
plain('color', 'Colour', col('value', '', '#c9a26b'), 'One colour to use in several places.')
plain('string', 'Text', txt('value', ''), 'A piece of text.')
plain('object', 'Object', obj('value', ''), 'One object of the scene to use in several places.')

define({
  type: 'scene_time', label: 'Time', group: I, note: 'Seconds and frames on the timeline: what makes a graph move.', params: [], inputs: [],
  outputs: [num('seconds', 'Seconds'), num('frame', 'Frame')], stamp: (c) => `${c.time}@${c.env.fps}`, run: (c) => ({ seconds: c.time, frame: c.time * c.env.fps })
})

/** Another object's shape keeps that object's look. */
const worn = new WeakMap<GeoSet, { id: string; set: GeoSet }>()
function wearing(s: GeoSet, id: string): GeoSet {
  const had = worn.get(s)
  if (had?.id === id) return had.set
  const m = s.mesh, set = m && !m.attrs.has('material') ? { ...s, mesh: withAttr(m, 'material', { domain: 'face', kind: 'int', data: new Float32Array(m.counts.length).fill(lookId({ object: id })) }) } : s
  worn.set(s, { id, set })
  return set
}

const objectKey = (c: Call, id: string): string => c.env.object(id)?.key ?? 'missing'
define({
  type: 'object_info', label: 'From object', group: I, note: 'The shape of another object in the scene, where it stands seen from this one, and its curve if it is one.',
  params: [choose('place', 'Placed', 'where', [['where', 'Where it stands'], ['here', 'At this object\'s middle']])], inputs: [obj()],
  outputs: [geo(), geo('curves', 'Its curve'), vec('location', 'Position'), rot('rotation', 'Turn'), vec('size', 'Size')],
  stamp: (c) => `${objectKey(c, c.str('object'))}|${c.env.object(c.str('object'))?.matrix.elements.map((x) => x.toFixed(4)).join() ?? ''}`,
  run: (c) => {
    const id = c.str('object')
    if (!id) throw new Error('Pick an object.')
    const o = c.env.object(id)
    if (!o) throw new Error(`There is no object "${id}" to use (an object can't use itself).`)
    const m = o.matrix, p = new Vector3(), q = new Quaternion(), s = new Vector3(), here = c.p('place') === 'here'
    m.decompose(p, q, s)
    const place = (g: GeoSet): GeoSet => (here ? g : transformSet(g, m))
    return { geometry: place(wearing(o.set, id)), curves: o.curves ? place({ curves: o.curves }) : {}, location: p.toArray(), rotation: q.toArray() as number[], size: o.size }
  }
})
define({
  type: 'group_objects', label: 'From group', group: I, note: 'Every object of a scene group, as copies to place: rocks to scatter, windows to choose from.',
  params: [choose('place', 'Placed', 'here', [['where', 'Where they stand'], ['here', 'Each at the middle']])], inputs: [obj('object', 'Group')], outputs: [geo('geometry', 'Copies'), int('count', 'How many')],
  stamp: (c) => c.env.members(c.str('object')).map((o) => `${o.key}|${o.matrix.elements.map((x) => x.toFixed(4)).join()}`).join(';'),
  run: (c) => {
    const list = c.env.members(c.str('object'))
    if (!list.length) throw new Error(c.str('object') ? 'That group has no objects to use.' : 'Pick a group.')
    const mat = new Float32Array(list.length * 16), id = new Matrix4()
    list.forEach((o, i) => (c.p('place') === 'where' ? o.matrix : id).toArray(mat, i * 16))
    return { geometry: { instances: { refs: list.map((o) => wearing(o.set, o.id)), ref: count(list.length), mat, attrs: new Map() } }, count: list.length }
  }
})
define({
  type: 'self', label: 'This object', group: I, note: 'The object the graph is on: its own shape, its curve if it is one, and its size.', params: [], inputs: [],
  outputs: [geo(), geo('curves', 'Its curve'), vec('size', 'Size')], stamp: (c) => c.env.selfKey,
  run: (c) => {
    const b = bounds(c.env.self)
    return { geometry: c.env.self, curves: c.env.selfCurves ? { curves: c.env.selfCurves } : {}, size: b ? b.max.clone().sub(b.min).toArray() : [0, 0, 0] }
  }
})

// ── What each point, face or copy knows of itself ──

const field = (type: string, label: string, note: string, outputs: Record<string, [ReturnType<typeof num>, FieldFn]>): void =>
  define({ type, label, group: F, note, params: [], inputs: [], outputs: Object.entries(outputs).map(([name, [s]]) => ({ ...s, name })), run: () => Object.fromEntries(Object.entries(outputs).map(([k, [, f]]) => [k, { f }])) })
const none = (ctx: Ctx, w = 1): Float32Array => new Float32Array(ctx.n * w)
/** Values worked out on one kind of element, for whichever asks. */
const from = (ctx: Ctx, comp: Comp, domain: Domain, w: number, make: () => Float32Array, bool = false): Float32Array =>
  ctx.comp !== comp || !ctx.set[comp] ? none(ctx, w) : adapt(ctx.set, comp, make(), w, domain, ctx.domain, bool)

field('position', 'Position', 'Where each point is, from the object\'s middle.', { position: [vec('position', 'Position'), FIELDS.position.f] })
field('normal', 'Normal', 'Which way each face or point looks.', { normal: [vec('normal', 'Normal'), FIELDS.normal.f] })
field('index', 'Number', 'Its place in the order: 0, 1, 2, ...', { index: [int('index', 'Number'), FIELDS.index.f] })
field('id', 'Lasting number', 'A number that stays with a point when others come and go; random values go by it.', { id: [int('id', 'Number'), FIELDS.id.f] })
field('radius', 'Radius', 'The thickness stored on curve points and loose points.', { radius: [num('radius', 'Radius'), (ctx) => attrField(ctx, 'radius', 'float') ?? none(ctx).fill(1)] })
field('uv', 'Texture position', 'Where each corner is on the texture.', { uv: [vec('uv', 'UV'), (ctx) => attrField(ctx, 'uv', 'vector') ?? none(ctx, 3)] })
field('curve_parameter', 'Along the curve', 'How far along its curve each point is, as a share, in pixels and by number.', {
  factor: [num('factor', 'Share'), (ctx) => from(ctx, 'curves', 'point', 1, () => {
    const c = ctx.set.curves!, l = lengthsOf(c), of = curveOfPoint(c)
    return Float32Array.from(l.at, (d, p) => (l.total[of[p]] ? d / l.total[of[p]] : 0))
  })],
  length: [num('length', 'Distance'), (ctx) => from(ctx, 'curves', 'point', 1, () => lengthsOf(ctx.set.curves!).at)],
  index: [int('index', 'Number on it'), (ctx) => from(ctx, 'curves', 'point', 1, () => {
    const c = ctx.set.curves!, s = curveStartsOf(c), of = curveOfPoint(c)
    return Float32Array.from(of, (i, p) => p - s[i])
  })]
})
field('curve_tangent', 'Curve direction', 'Which way the curve runs at each point.', { tangent: [vec('tangent', 'Direction'), (ctx) => from(ctx, 'curves', 'point', 3, () => framesOf(ctx.set.curves!).tangent)], normal: [vec('normal', 'Up'), (ctx) => from(ctx, 'curves', 'point', 3, () => framesOf(ctx.set.curves!).normal)] })
field('curve_info', 'Curve', 'Each curve\'s length, number of points, and whether it is closed.', {
  length: [num('length', 'Length'), (ctx) => from(ctx, 'curves', 'curve', 1, () => lengthsOf(lineOf(ctx.set.curves!)).total)],
  points: [int('points', 'Points'), (ctx) => from(ctx, 'curves', 'curve', 1, () => Float32Array.from(ctx.set.curves!.counts))],
  closed: [yes('closed', 'Closed'), (ctx) => from(ctx, 'curves', 'curve', 1, () => Float32Array.from(ctx.set.curves!.closed), true)]
})
define({
  type: 'endpoints', label: 'Curve ends', group: F, note: 'Picks the first and last points of each curve.', params: [], inputs: [single(int('start', 'At the start', 1, { min: 0 })), single(int('end', 'At the end', 1, { min: 0 }))], outputs: [yes('selection', 'Selection')],
  run: (c) => {
    const a = c.int('start'), b = c.int('end')
    return { selection: { f: (ctx) => from(ctx, 'curves', 'point', 1, () => {
      const cv = ctx.set.curves!, s = curveStartsOf(cv), of = curveOfPoint(cv)
      return Float32Array.from(of, (i, p) => +(p - s[i] < a || s[i + 1] - 1 - p < b))
    }, true) } }
  }
})
field('edge_info', 'Edge', 'The angle between the faces on each edge, its length, and whether it is an open rim.', {
  angle: [num('angle', 'Angle'), (ctx) => from(ctx, 'mesh', 'edge', 1, () => edgeAngles(ctx.set.mesh!))],
  length: [num('length', 'Length'), (ctx) => from(ctx, 'mesh', 'edge', 1, () => {
    const m = ctx.set.mesh!, e = edgesOf(m), P = m.pos
    return Float32Array.from({ length: e.count }, (_, i) => Math.hypot(P[e.a[i] * 3] - P[e.b[i] * 3], P[e.a[i] * 3 + 1] - P[e.b[i] * 3 + 1], P[e.a[i] * 3 + 2] - P[e.b[i] * 3 + 2]))
  })],
  boundary: [yes('boundary', 'Open rim'), (ctx) => from(ctx, 'mesh', 'edge', 1, () => Float32Array.from(edgesOf(ctx.set.mesh!).f1.subarray(0, edgesOf(ctx.set.mesh!).count), (f) => +(f < 0)), true)]
})
field('face_info', 'Face', 'Each face\'s area and number of corners.', {
  area: [num('area', 'Area'), (ctx) => from(ctx, 'mesh', 'face', 1, () => faceAreas(ctx.set.mesh!))], corners: [int('corners', 'Corners'), (ctx) => from(ctx, 'mesh', 'face', 1, () => Float32Array.from(ctx.set.mesh!.counts))]
})
field('point_info', 'Point neighbours', 'How many faces and edges meet at each point.', {
  faces: [int('faces', 'Faces'), (ctx) => from(ctx, 'mesh', 'point', 1, () => { const s = facesAt(ctx.set.mesh!).start; return Float32Array.from({ length: meshPoints(ctx.set.mesh!) }, (_, v) => s[v + 1] - s[v]) })],
  edges: [int('edges', 'Edges'), (ctx) => from(ctx, 'mesh', 'point', 1, () => {
    const e = edgesOf(ctx.set.mesh!), out = new Float32Array(meshPoints(ctx.set.mesh!))
    for (let i = 0; i < e.count; i++) { out[e.a[i]]++; out[e.b[i]]++ }
    return out
  })]
})
field('island', 'Separate piece', 'Which connected piece each part belongs to, and how many there are.', {
  index: [int('index', 'Piece'), (ctx) => from(ctx, 'mesh', 'point', 1, () => Float32Array.from(islandsOf(ctx.set.mesh!).of))], count: [int('count', 'Pieces'), (ctx) => none(ctx).fill(ctx.set.mesh ? islandsOf(ctx.set.mesh).count : 0)]
})
const parts = (ctx: Ctx, w: number, get: (q: Quaternion, s: Vector3) => number[]): Float32Array => {
  const out = none(ctx, w), inst = ctx.set.instances
  if (ctx.comp !== 'instances' || !inst) return out
  const m = new Matrix4(), p = new Vector3(), q = new Quaternion(), s = new Vector3()
  for (let i = 0; i < ctx.n; i++) {
    m.fromArray(inst.mat, i * 16).decompose(p, q, s)
    out.set(get(q, s), i * w)
  }
  return out
}
field('instance_info', 'Copy', 'How each copy is turned and sized.', { rotation: [rot('rotation', 'Turn'), (ctx) => parts(ctx, 4, (q) => q.toArray())], scale: [vec('scale', 'Size'), (ctx) => parts(ctx, 3, (_, s) => s.toArray())] })

define({
  type: 'facing', label: 'Facing', group: F, note: 'Picks faces or points that look a given way: the tops of things, the front.', params: [],
  inputs: [vec('direction', 'Toward', [0, 1, 0]), num('angle', 'Within', 45, { unit: '°', min: 0, max: 180 })], outputs: [yes('selection', 'Selection')],
  run: (c) => {
    const dir = c.num('direction'), ang = c.num('angle')
    return { selection: { f: (ctx) => {
      const n = FIELDS.normal.f(ctx), d = run(dir, ctx), a = run(ang, ctx), out = none(ctx)
      for (let i = 0; i < ctx.n; i++) {
        const x = d.d[i * d.s], y = d.d[i * d.s + 1], z = d.d[i * d.s + 2], l = Math.hypot(x, y, z) || 1
        out[i] = +((n[i * 3] * x + n[i * 3 + 1] * y + n[i * 3 + 2] * z) / l >= Math.cos((a.d[i * a.s] * Math.PI) / 180) - 1e-6)
      }
      return out
    } } }
  }
})

// ── Any geometry ──

define({
  type: 'join', label: 'Join', group: G, note: 'Puts any number of geometries together.', params: [], inputs: [geo('geometry', 'Geometry', { multi: true })], outputs: [geo()], run: (c) => ({ geometry: joinSets(c.geos()) })
})
define({
  type: 'transform', label: 'Move, turn, scale', group: G, note: 'Moves the geometry as a whole.', params: [],
  inputs: [geo(), single(vec('translation', 'Move', [0, 0, 0], { unit: 'px' })), single(rot('rotation', 'Turn')), single(vec('scale', 'Size', [1, 1, 1]))], outputs: [geo()],
  run: (c) => ({ geometry: transformSet(c.geo(), new Matrix4().compose(new Vector3(...c.three('translation')), new Quaternion(...c.three('rotation')), new Vector3(...c.three('scale')))) })
})

define({
  type: 'set_position', label: 'Move points', group: G, note: 'Moves points one by one: by an offset that may differ for each, or to a new place.', params: [],
  inputs: [geo(), picks(), vec('position', 'To', undefined, { implicit: 'position' }), vec('offset', 'And by', [0, 0, 0], { unit: 'px' })], outputs: [geo()],
  run: (c) => {
    const s = c.geo(), out: GeoSet = { ...s }
    for (const comp of [...compsWith(s, 'point'), ...compsWith(s, 'instance')]) {
      const ctx = ctxOf(s, comp, comp === 'instances' ? 'instance' : 'point'), sel = c.picked('selection', ctx), p = c.on('position', ctx), o = c.on('offset', ctx)
      const was = FIELDS.position.f(ctx), pos = was.slice()
      for (let i = 0; i < ctx.n; i++) if (!sel || sel[i]) for (let k = 0; k < 3; k++) pos[i * 3 + k] = p.d[i * p.s + k] + o.d[i * o.s + k]
      if (comp === 'mesh') out.mesh = movedMesh(s.mesh!, pos)
      else if (comp === 'instances') {
        const mat = s.instances!.mat.slice()
        for (let i = 0; i < ctx.n; i++) for (let k = 0; k < 3; k++) mat[i * 16 + 12 + k] = pos[i * 3 + k]
        out.instances = { ...s.instances!, mat }
      } else out[comp] = { ...s[comp]!, pos } as never
    }
    return { geometry: out }
  }
})

define({
  type: 'displace', label: 'Push out', group: G, note: 'Pushes points out along the way they face, by a number that may differ for each: noise makes rocks and ground.', params: [],
  inputs: [geo(), picks(), num('distance', 'By', 10, { unit: 'px' })], outputs: [geo()],
  run: (c) => ({ geometry: overMeshes(c.geo(), (m, own) => {
    const ctx = ctxOf(own, 'mesh', 'point'), sel = c.picked('selection', ctx), d = c.on('distance', ctx), n = FIELDS.normal.f(ctx), pos = m.pos.slice()
    for (let i = 0; i < ctx.n; i++) if (!sel || sel[i]) for (let k = 0; k < 3; k++) pos[i * 3 + k] += n[i * 3 + k] * d.d[i * d.s]
    return movedMesh(m, pos)
  }) })
})

/** What stays of a set when some of its elements are picked: those, or the rest. */
function keepPicked(c: Call, s: GeoSet, domain: Domain, want: boolean): GeoSet {
  const out: GeoSet = { ...s }
  if (domain === 'curve') {
    if (s.curves) {
      const sel = c.picked('selection', ctxOf(s, 'curves', 'curve'))
      out.curves = keepCurves(s.curves, (i) => (!sel || sel[i] === 1) === want)
    }
  } else if (domain === 'instance') {
    if (s.instances) {
      const sel = c.picked('selection', ctxOf(s, 'instances', 'instance'))
      out.instances = pickInstances(s.instances, [...count(s.instances.ref.length)].filter((i) => (!sel || sel[i] === 1) === want))
    }
  } else {
    if (s.mesh) {
      const m = s.mesh, sel = c.picked('selection', ctxOf(s, 'mesh', domain)), on = (i: number): boolean => (!sel || sel[i] === 1) === want
      const st = startsOf(m)
      if (domain === 'face') out.mesh = keepParts(m, on)
      else if (domain === 'edge') {
        // A face goes with any of its edges.
        const e = edgesOf(m)
        out.mesh = keepParts(m, (f) => { for (let k = st[f]; k < st[f + 1]; k++) if (!on(e.side[k])) return false; return true })
      } else out.mesh = keepParts(m, (f) => { for (let k = st[f]; k < st[f + 1]; k++) if (!on(m.verts[k])) return false; return true }, on)
    }
    if (domain === 'point') {
      if (s.points) {
        const sel = c.picked('selection', ctxOf(s, 'points', 'point'))
        out.points = pickPoints(s.points, [...count(s.points.pos.length / 3)].filter((i) => (!sel || sel[i] === 1) === want))
      }
      if (s.curves) {
        const cv = s.curves, sel = c.picked('selection', ctxOf(s, 'curves', 'point')), st = curveStartsOf(cv), pts: number[] = [], counts: number[] = [], own: number[] = []
        for (let i = 0; i < cv.counts.length; i++) {
          const mine = [...count(cv.counts[i])].map((k) => st[i] + k).filter((p) => (!sel || sel[p] === 1) === want)
          if (!mine.length) continue
          pts.push(...mine)
          counts.push(mine.length)
          own.push(i)
        }
        const pos = new Float32Array(pts.length * 3)
        pts.forEach((p, i) => { for (let k = 0; k < 3; k++) pos[i * 3 + k] = cv.pos[p * 3 + k] })
        const attrs = new Map([...cv.attrs].map(([n, a]): [string, Attr] => {
          const w = WIDTH[a.kind], src = a.domain === 'curve' ? own : pts, d = new Float32Array(src.length * w)
          src.forEach((x, i) => { for (let k = 0; k < w; k++) d[i * w + k] = a.data[x * w + k] })
          return [n, { ...a, data: d }]
        }))
        out.curves = { pos, counts: Uint32Array.from(counts), closed: Uint8Array.from(own, (i) => cv.closed[i]), attrs }
      }
    }
  }
  return tidy(out)
}
const PARTS: Domain[] = ['point', 'edge', 'face', 'curve', 'instance']
define({
  type: 'delete', label: 'Delete', group: G, note: 'Takes away the picked points, edges, faces, curves or copies.', params: [onDomain('point', PARTS)], inputs: [geo(), picks()], outputs: [geo()],
  run: (c) => ({ geometry: keepPicked(c, c.geo(), c.p<Domain>('domain'), false) })
})
define({
  type: 'separate', label: 'Separate', group: G, note: 'Splits geometry in two: what is picked, and the rest.', params: [onDomain('point', PARTS)], inputs: [geo(), picks()], outputs: [geo('selected', 'Picked'), geo('rest', 'The rest')],
  run: (c) => {
    const d = c.p<Domain>('domain'), s = c.geo()
    // Only the kind of part it goes by is in the picked half.
    const only: GeoSet = d === 'instance' ? { instances: s.instances } : d === 'curve' ? { curves: s.curves } : d === 'point' ? { mesh: s.mesh, curves: s.curves, points: s.points } : { mesh: s.mesh }
    return { selected: c.wants('selected') ? keepPicked(c, tidy(only), d, true) : {}, rest: c.wants('rest') ? keepPicked(c, s, d, false) : {} }
  }
})
define({
  type: 'components', label: 'Split by kind', group: G, note: 'Mesh, curves, loose points and copies, each on its own.', params: [], inputs: [geo()], outputs: [geo('mesh', 'Mesh'), geo('curves', 'Curves'), geo('points', 'Points'), geo('instances', 'Copies')],
  run: (c) => { const s = c.geo(); return { mesh: tidy({ mesh: s.mesh }), curves: tidy({ curves: s.curves }), points: tidy({ points: s.points }), instances: tidy({ instances: s.instances }) } }
})
define({
  type: 'duplicate', label: 'Double up', group: G, marks: true, note: 'Copies the picked points, faces, curves or copies in place, a number of times that may differ for each.',
  params: [onDomain('point', ['point', 'face', 'curve', 'instance'])], inputs: [geo(), picks(), int('amount', 'Copies', 1, { min: 0, max: 1000 })], outputs: [geo(), int('index', 'Which copy')],
  run: (c) => {
    const s = c.geo(), d = c.p<Domain>('domain'), name = c.mark('index'), out: GeoSet = {}
    const comp = compsWith(s, d)
    for (const k of d === 'point' && comp.includes('points') ? (['points'] as Comp[]) : comp.slice(0, 1)) {
      const ctx = ctxOf(s, k, d), sel = c.picked('selection', ctx), a = c.on('amount', ctx), src: number[] = [], copy: number[] = []
      for (let i = 0; i < ctx.n; i++) if (!sel || sel[i]) for (let j = 0; j < Math.min(1000, Math.round(a.d[i * a.s])); j++) { src.push(i); copy.push(j) }
      if (src.length > 1_000_000) throw new Error('That makes more than a million copies.')
      const mark: Attr = { domain: d, kind: 'int', data: Float32Array.from(copy) }
      if (d === 'instance') out.instances = withAttr(pickInstances(s.instances!, src), name, mark)
      else if (d === 'curve') out.curves = withAttr(joinSets(src.map((i) => ({ curves: keepCurves(s.curves!, (x) => x === i) }))).curves!, name, mark)
      else if (d === 'face') {
        const m = s.mesh!, st = startsOf(m), nc = src.reduce((n, f) => n + m.counts[f], 0), pos = new Float32Array(nc * 3), vf = new Uint32Array(nc), cf = new Uint32Array(nc)
        let q = 0
        for (const f of src) for (let x = st[f]; x < st[f + 1]; x++) { vf[q] = m.verts[x]; cf[q] = x; for (let z = 0; z < 3; z++) pos[q * 3 + z] = m.pos[m.verts[x] * 3 + z]; q++ }
        const attrs = new Map([...m.attrs].filter(([, x]) => x.domain !== 'edge').map(([n, x]): [string, Attr] => {
          const w = WIDTH[x.kind], g = x.domain === 'face' ? src : x.domain === 'point' ? vf : cf, data = new Float32Array(g.length * w)
          for (let i = 0; i < g.length; i++) for (let z = 0; z < w; z++) data[i * w + z] = x.data[g[i] * w + z]
          return [n, { ...x, data }]
        }))
        out.mesh = withAttr({ pos, counts: Uint32Array.from(src, (f) => m.counts[f]), verts: count(nc), attrs }, name, mark)
      } else {
        const p: GeoPoints = k === 'points' ? s.points! : { pos: s[k as 'mesh' | 'curves']!.pos, attrs: new Map([...compAttrs(s, k)!].filter(([, x]) => x.domain === 'point')) }
        out.points = withAttr(pickPoints(p, src), name, mark)
      }
    }
    return { geometry: tidy(out), index: { attr: name } }
  }
})
define({
  type: 'merge_by_distance', label: 'Weld points', group: G, note: 'Joins points of a mesh that are closer than a distance.', params: [], inputs: [geo(), picks(), single(num('distance', 'Closer than', 0.1, { unit: 'px', min: 0 }))], outputs: [geo()],
  run: (c) => ({ geometry: overMeshes(c.geo(), (m, own) => weld(m, c.one('distance'), c.picked('selection', ctxOf(own, 'mesh', 'point')))) })
})
define({
  type: 'bounding_box', label: 'Bounding box', group: G, note: 'The box round everything, with its size, middle and corners.', params: [], inputs: [geo()], outputs: [geo('geometry', 'Box'), vec('size', 'Size'), vec('center', 'Middle'), vec('min', 'Lowest corner'), vec('max', 'Highest corner')],
  run: (c) => {
    const b = bounds(c.geo())
    if (!b) return {}
    const size = b.max.clone().sub(b.min), mid = b.max.clone().add(b.min).multiplyScalar(0.5)
    return { geometry: transformSet({ mesh: boxMesh(size.x, size.y, size.z) }, new Matrix4().makeTranslation(mid)), size: size.toArray(), center: mid.toArray(), min: b.min.toArray(), max: b.max.toArray() }
  }
})
define({
  type: 'convex_hull', label: 'Tight skin', group: G, note: 'The tightest skin round all the points, with no hollows.', params: [], inputs: [geo()], outputs: [geo()],
  run: (c) => { const s = c.geo(), all = compsWith(s, 'point').flatMap((k) => [...s[k as 'mesh']!.pos]); return { geometry: { mesh: hullMesh(Float32Array.from(all)) } } }
})
define({
  type: 'to_instance', label: 'As one copy', group: G, note: 'Wraps geometry as a single copy, to be moved, turned and copied as a whole. Several wires give one copy each.', params: [], inputs: [geo('geometry', 'Geometry', { multi: true })], outputs: [geo('geometry', 'Copies')],
  run: (c) => {
    const l = c.geos(), mat = new Float32Array(l.length * 16)
    for (let i = 0; i < l.length; i++) new Matrix4().toArray(mat, i * 16)
    return { geometry: tidy({ instances: { refs: l, ref: count(l.length), mat, attrs: new Map() } }) }
  }
})
define({
  type: 'split_to_instances', label: 'Pieces as copies', group: G, note: 'Makes every separate piece (or whatever shares a number) a copy of its own, turning about its own middle.',
  params: [choose('by', 'By', 'island', [['island', 'Separate piece'], ['number', 'Number']])], inputs: [geo(), int('number', 'Number', 0, { when: (v) => v.by === 'number' })], outputs: [geo('geometry', 'Copies')],
  run: (c) => {
    const s = c.geo(), out: GeoInstances[] = []
    if (s.mesh) {
      const m = s.mesh, isl = c.p('by') === 'island' ? islandsOf(m).of : null, st = startsOf(m)
      const of = isl ? Float32Array.from(m.counts, (_, f) => isl[m.verts[st[f]]]) : c.all('number', ctxOf(s, 'mesh', 'face')), groups = [...new Set(of)]
      if (groups.length > 20_000) throw new Error('More than 20,000 pieces.')
      const lists = new Map(groups.map((g) => [g, new Set<number>()]))
      of.forEach((g, f) => lists.get(g)!.add(f))
      const refs: GeoSet[] = [], mat = new Float32Array(groups.length * 16)
      groups.forEach((g, i) => {
        const one = { mesh: keepParts(m, (f) => lists.get(g)!.has(f)) }, b = bounds(one)!, mid = b.max.clone().add(b.min).multiplyScalar(0.5)
        refs.push(transformSet(one, new Matrix4().makeTranslation(mid.clone().negate())))
        new Matrix4().makeTranslation(mid).toArray(mat, i * 16)
      })
      out.push({ refs, ref: count(refs.length), mat, attrs: new Map() })
    }
    return { geometry: joinSets([tidy({ ...s, mesh: undefined }), ...out.map((instances) => ({ instances }))]) }
  }
})
define({
  type: 'sort', label: 'Put in order', group: G, note: 'Renumbers loose points or copies by a value: left to right, near to far.', params: [onDomain('point', ['point', 'instance'])], inputs: [geo(), num('by', 'By')], outputs: [geo()],
  run: (c) => {
    const s = c.geo(), k: Comp = c.p('domain') === 'instance' ? 'instances' : 'points'
    if (!s[k]) return { geometry: s }
    const ctx = ctxOf(s, k, c.p<Domain>('domain')), v = c.all('by', ctx), order = [...count(ctx.n)].sort((a, b) => v[a] - v[b] || a - b)
    return { geometry: k === 'points' ? { ...s, points: pickPoints(s.points!, order) } : { ...s, instances: pickInstances(s.instances!, order) } }
  }
})

// ── Stored values ──

/** A name people may use: no dots in front, those are the app's. */
const attrName = (c: Call): string => {
  const n = c.p('name').trim()
  if (!n || n.startsWith('.')) throw new Error('Give the value a name.')
  if (['uv', 'smooth', 'material', 'crease'].includes(n)) throw new Error(`"${n}" is set with its own node.`)
  return n
}
define({
  type: 'store', label: 'Store value', group: A, note: 'Keeps a value on every point, face, curve or copy under a name, to read back anywhere later on. "color" tints, "radius" thickens curves, "id" keeps random values steady.',
  params: [words('name', 'Name', 'value'), dataKind(), onDomain('point')], inputs: [geo(), picks(), typed('value', 'Value')], outputs: [geo()],
  run: (c) => {
    const s = c.geo(), d = c.p<Domain>('domain'), name = attrName(c), kind = c.p('data') as NumKind, w = WIDTH[kind]
    let out = s
    for (const comp of compsWith(s, d)) {
      const ctx = ctxOf(s, comp, d), sel = c.picked('selection', ctx), v = c.all('value', ctx).slice()
      if (sel) {
        const was = attrField(ctx, name, kind)
        for (let i = 0; i < ctx.n; i++) if (!sel[i]) for (let k = 0; k < w; k++) v[i * w + k] = was?.[i * w + k] ?? 0
      }
      out = setAttr(out, comp, name, { domain: d, kind, data: v })
    }
    if (out === s && (s.mesh || s.curves || s.points || s.instances)) c.warn(`This geometry has no ${DOMAINS.find(([x]) => x === d)![1].toLowerCase()}.`)
    return { geometry: out }
  }
})
define({
  type: 'named_value', label: 'Stored value', group: A, note: 'Reads a value kept under a name.', params: [words('name', 'Name', 'value'), dataKind()], inputs: [], outputs: [typed('value', 'Value'), yes('exists', 'Is there')],
  run: (c) => { const n = c.p('name').trim(); return { value: { attr: n }, exists: { f: (ctx) => none(ctx).fill(+!!compAttrs(ctx.set, ctx.comp)?.has(n)) } } }
})
define({
  type: 'remove_value', label: 'Forget value', group: A, note: 'Takes a stored value off the geometry.', params: [words('name', 'Name', 'value')], inputs: [geo()], outputs: [geo()],
  run: (c) => { const n = attrName(c); let s = c.geo(); for (const k of ['mesh', 'curves', 'points', 'instances'] as Comp[]) if (s[k]?.attrs.has(n)) s = setAttr(s, k, n, null); return { geometry: s } }
})
define({
  type: 'capture', label: 'Remember', group: A, marks: true, note: 'Works a value out here and now, and keeps it as the geometry changes afterwards.', params: [dataKind(), onDomain('point')], inputs: [geo(), typed('value', 'Value')], outputs: [geo(), typed('value', 'Value')],
  run: (c) => {
    const s = c.geo(), d = c.p<Domain>('domain'), name = c.mark('value'), kind = c.p('data') as NumKind
    let out = s
    for (const comp of compsWith(s, d)) out = setAttr(out, comp, name, { domain: d, kind, data: c.all('value', ctxOf(s, comp, d)) })
    return { geometry: out, value: { attr: name } }
  }
})
const compFor = (s: GeoSet, d: Domain): Comp | null => compsWith(s, d)[0] ?? null
define({
  type: 'domain_size', label: 'How many', group: A, note: 'Counts points, edges, faces, curves and copies.', params: [], inputs: [geo()], outputs: [int('points', 'Points'), int('edges', 'Edges'), int('faces', 'Faces'), int('curves', 'Curves'), int('instances', 'Copies')],
  run: (c) => {
    const s = c.geo()
    return { points: compsWith(s, 'point').reduce((n, k) => n + domainSize(s, k, 'point'), 0), edges: s.mesh ? edgesOf(s.mesh).count : 0, faces: s.mesh?.counts.length ?? 0, curves: s.curves?.counts.length ?? 0, instances: s.instances?.ref.length ?? 0 }
  }
})
define({
  type: 'statistic', label: 'Statistics', group: A, note: 'One number for the whole: smallest, largest, average, total, middle and spread.', params: [dataKind('float', [['float', 'Number'], ['vector', 'Vector']]), onDomain('point')],
  inputs: [geo(), picks(), typed('value', 'Value')], outputs: [typed('min', 'Smallest'), typed('max', 'Largest'), typed('mean', 'Average'), typed('sum', 'Total'), typed('median', 'Middle'), typed('range', 'Smallest to largest'), typed('deviation', 'Spread')],
  run: (c) => {
    const s = c.geo(), d = c.p<Domain>('domain'), w = WIDTH[c.p('data') as NumKind], comp = compFor(s, d), out: Record<string, number[]> = { min: [], max: [], mean: [], sum: [], median: [], range: [], deviation: [] }
    if (!comp) return Object.fromEntries(Object.keys(out).map((k) => [k, new Array(w).fill(0)]))
    const ctx = ctxOf(s, comp, d), sel = c.picked('selection', ctx), v = c.all('value', ctx)
    for (let k = 0; k < w; k++) {
      const l = [...count(ctx.n)].filter((i) => !sel || sel[i]).map((i) => v[i * w + k]).sort((a, b) => a - b), n = l.length, sum = l.reduce((a, b) => a + b, 0), mean = n ? sum / n : 0
      out.min.push(l[0] ?? 0); out.max.push(l[n - 1] ?? 0); out.mean.push(mean); out.sum.push(sum); out.range.push((l[n - 1] ?? 0) - (l[0] ?? 0))
      out.median.push(n ? (n % 2 ? l[(n - 1) / 2] : (l[n / 2 - 1] + l[n / 2]) / 2) : 0)
      out.deviation.push(n ? Math.sqrt(l.reduce((a, b) => a + (b - mean) ** 2, 0) / n) : 0)
    }
    return out
  }
})
define({
  type: 'accumulate', label: 'Running total', group: A, note: 'Adds a value up in order: the total up to each point, before it, and of all; separately for each group number.', params: [dataKind('float', [['float', 'Number'], ['vector', 'Vector']])],
  inputs: [typed('value', 'Value', { def: 1 }), int('group', 'Group')], outputs: [typed('leading', 'Up to and with it'), typed('trailing', 'Before it'), typed('total', 'Total')],
  run: (c) => {
    const w = WIDTH[c.p('data') as NumKind], val = c.num('value'), grp = c.num('group')
    const make = (which: number): Raw => ({ f: (ctx) => {
      const v = run(val, ctx), g = run(grp, ctx), sums = new Map<number, number[]>(), out = none(ctx, w)
      for (let i = 0; i < ctx.n; i++) {
        const key = g.d[i * g.s], t = sums.get(key) ?? new Array<number>(w).fill(0)
        for (let k = 0; k < w; k++) { if (which === 1) out[i * w + k] = t[k]; t[k] += v.d[i * v.s + k]; if (which === 0) out[i * w + k] = t[k] }
        sums.set(key, t)
      }
      if (which === 2) for (let i = 0; i < ctx.n; i++) out.set(sums.get(g.d[i * g.s])!, i * w)
      return out
    } })
    return { leading: make(0), trailing: make(1), total: make(2) }
  }
})
define({
  type: 'group_average', label: 'Average by group', group: A, note: 'The average, smallest and largest among everything that shares a number (a separate piece, say).', params: [dataKind('float', [['float', 'Number'], ['vector', 'Vector']])],
  inputs: [typed('value', 'Value'), int('group', 'Group')], outputs: [typed('mean', 'Average'), typed('min', 'Smallest'), typed('max', 'Largest')],
  run: (c) => {
    const w = WIDTH[c.p('data') as NumKind], val = c.num('value'), grp = c.num('group')
    const make = (which: number): Raw => ({ f: (ctx) => {
      const v = run(val, ctx), g = run(grp, ctx), got = new Map<number, { a: number[]; n: number }>(), out = none(ctx, w)
      for (let i = 0; i < ctx.n; i++) {
        const key = g.d[i * g.s], was = got.get(key), x = Array.from({ length: w }, (_, k) => v.d[i * v.s + k])
        if (!was) got.set(key, { a: x, n: 1 })
        else { was.n++; for (let k = 0; k < w; k++) was.a[k] = which === 0 ? was.a[k] + x[k] : which === 1 ? Math.min(was.a[k], x[k]) : Math.max(was.a[k], x[k]) }
      }
      for (let i = 0; i < ctx.n; i++) { const t = got.get(g.d[i * g.s])!; for (let k = 0; k < w; k++) out[i * w + k] = which === 0 ? t.a[k] / t.n : t.a[k] }
      return out
    } })
    return { mean: make(0), min: make(1), max: make(2) }
  }
})
define({
  type: 'evaluate_on', label: 'Worked out on', group: A, note: 'Works a value out per face (or point, curve ...) first, then hands it to whatever asks: one random number for a whole face.', params: [dataKind(), onDomain('face')], inputs: [typed('value', 'Value')], outputs: [typed('value', 'Value')],
  run: (c) => {
    const v = c.num('value'), d = c.p<Domain>('domain'), kind = c.p('data') as NumKind
    return { value: { f: (ctx) => {
      if (d === ctx.domain) return runAll(v, ctx)
      if (!compsWith(ctx.set, d).includes(ctx.comp)) return runAll(v, ctx)
      return adapt(ctx.set, ctx.comp, runAll(v, ctxOf(ctx.set, ctx.comp, d)), WIDTH[kind], d, ctx.domain, kind === 'bool')
    } } }
  }
})
define({
  type: 'value_at', label: 'Value at number', group: A, note: 'The value another element of the same geometry has, by its number: the next point, the one before.', params: [dataKind()], inputs: [int('index', 'Number'), typed('value', 'Value')], outputs: [typed('value', 'Value')],
  run: (c) => {
    const v = c.num('value'), ix = c.num('index'), w = WIDTH[c.p('data') as NumKind]
    return { value: { f: (ctx) => { const a = run(v, ctx), i0 = run(ix, ctx), out = none(ctx, w); for (let i = 0; i < ctx.n; i++) { const j = Math.max(0, Math.min(ctx.n - 1, Math.round(i0.d[i * i0.s]))); for (let k = 0; k < w; k++) out[i * w + k] = a.d[j * a.s + k] } return out } } }
  }
})
define({
  type: 'blur', label: 'Blur value', group: A, note: 'Softens a value by averaging it with its neighbours over and over.', params: [dataKind('float', [['float', 'Number'], ['vector', 'Vector'], ['color', 'Colour']])], inputs: [typed('value', 'Value'), single(int('steps', 'Steps', 4, { min: 0, max: 200 })), num('weight', 'Strength', 1, { min: 0, max: 1 })], outputs: [typed('value', 'Value')],
  run: (c) => {
    const val = c.num('value'), steps = c.int('steps'), wt = c.num('weight'), w = WIDTH[c.p('data') as NumKind]
    return { value: { f: (ctx) => {
      let d = runAll(val, ctx).slice()
      const k = run(wt, ctx), pairs: [number, number][] = []
      if (ctx.comp === 'mesh' && ctx.set.mesh) {
        const e = edgesOf(ctx.set.mesh)
        for (let i = 0; i < e.count; i++) if (ctx.domain === 'point') pairs.push([e.a[i], e.b[i]]); else if (ctx.domain === 'face' && e.f1[i] >= 0) pairs.push([e.f0[i], e.f1[i]])
      } else if (ctx.comp === 'curves' && ctx.domain === 'point') {
        const cv = ctx.set.curves!, s = curveStartsOf(cv)
        for (let i = 0; i < cv.counts.length; i++) { for (let p = s[i]; p + 1 < s[i + 1]; p++) pairs.push([p, p + 1]); if (cv.closed[i] && cv.counts[i] > 2) pairs.push([s[i + 1] - 1, s[i]]) }
      }
      for (let q = 0; q < steps; q++) {
        const sum = d.slice(), n = new Uint32Array(ctx.n).fill(1)
        for (const [a, b] of pairs) { n[a]++; n[b]++; for (let j = 0; j < w; j++) { sum[a * w + j] += d[b * w + j]; sum[b * w + j] += d[a * w + j] } }
        const next = d.slice()
        for (let i = 0; i < ctx.n; i++) for (let j = 0; j < w; j++) next[i * w + j] += (sum[i * w + j] / n[i] - d[i * w + j]) * k.d[i * k.s]
        d = next
      }
      return d
    } } }
  }
})

// ── Looking other geometry up ──

const surface = (c: Call, name = 'target'): NonNullable<GeoSet['mesh']> => {
  const m = c.geo(name).mesh
  if (!m || !m.counts.length) throw new Error('The surface has no faces (copies have to be made real first).')
  treeOf(m)
  return m
}
/** One lookup shared by several outputs, once per geometry that asks. */
function shared<T>(key: string, work: (ctx: Ctx) => T): (ctx: Ctx) => T {
  const done = new WeakMap<Ctx, T>()
  void key
  return (ctx) => { let t = done.get(ctx); if (t === undefined) done.set(ctx, (t = work(ctx))); return t }
}
const POINT = vec('position', 'From', undefined, { implicit: 'position' })
define({
  type: 'proximity', label: 'Nearest place', group: S, note: 'The nearest place on a mesh, curve or cloud of points, and how far off it is.', params: [choose('to', 'On', 'surface', [['surface', 'Its faces'], ['points', 'Its points']])],
  inputs: [geo('target', 'Of'), POINT], outputs: [vec('position', 'Place'), num('distance', 'Distance')],
  run: (c) => {
    const s = c.geo('target'), pv = c.num('position'), m = s.mesh?.counts.length && c.p('to') === 'surface' ? surface(c) : null
    const cloud = m ? null : cloudOf(Float32Array.from(compsWith(s, 'point').flatMap((k) => [...(k === 'curves' ? lineOf(s.curves!) : s[k as 'mesh']!).pos])))
    if (!m && !cloud) throw new Error('There is nothing to be near to.')
    const find = shared(c.key, (ctx) => {
      const p = run(pv, ctx), at = none(ctx, 3), d = none(ctx), v = new Vector3()
      for (let i = 0; i < ctx.n; i++) {
        v.set(p.d[i * p.s], p.d[i * p.s + 1], p.d[i * p.s + 2])
        if (m) { const h = nearestOn(m, v); if (h) { h.p.toArray(at, i * 3); d[i] = h.distance } }
        else { const [j, dist] = cloud!.nearest(v.x, v.y, v.z); for (let k = 0; k < 3; k++) at[i * 3 + k] = cloud!.pos[j * 3 + k]; d[i] = dist }
      }
      return { at, d }
    })
    return { position: { f: (ctx) => find(ctx).at }, distance: { f: (ctx) => find(ctx).d } }
  }
})
define({
  type: 'raycast', label: 'Cast a ray', group: S, note: 'Looks from each point along a direction and tells what it hits: dropping things onto ground.', params: [dataKind()],
  inputs: [geo('target', 'Onto'), POINT, vec('direction', 'Along', [0, -1, 0]), num('length', 'As far as', 100000, { unit: 'px', min: 0 }), typed('value', 'Value to read there')],
  outputs: [yes('hit', 'Hit'), vec('position', 'Place'), vec('normal', 'Way it faces'), num('distance', 'Distance'), typed('value', 'Value')],
  run: (c) => {
    const m = surface(c), pv = c.num('position'), dv = c.num('direction'), lv = c.num('length'), kind = c.p('data') as NumKind
    const look = shared(c.key, (ctx) => {
      const p = run(pv, ctx), d = run(dv, ctx), l = run(lv, ctx), a = new Vector3(), b = new Vector3(), tri = new Int32Array(ctx.n).fill(-1), bary = new Float32Array(ctx.n * 3), at = none(ctx, 3), far = none(ctx)
      for (let i = 0; i < ctx.n; i++) {
        a.set(p.d[i * p.s], p.d[i * p.s + 1], p.d[i * p.s + 2])
        b.set(d.d[i * d.s], d.d[i * d.s + 1], d.d[i * d.s + 2])
        const h = b.lengthSq() ? castRay(m, a, b, l.d[i * l.s]) : null
        far[i] = l.d[i * l.s]
        if (h) { tri[i] = h.tri; far[i] = h.distance; h.p.toArray(at, i * 3); bary.set(weightsAt(m, h.tri, h.p), i * 3) }
      }
      return { tri, bary, at, far }
    })
    return {
      hit: { f: (ctx) => Float32Array.from(look(ctx).tri, (t) => +(t >= 0)) }, position: { f: (ctx) => look(ctx).at }, distance: { f: (ctx) => look(ctx).far },
      normal: { f: (ctx) => normalsAt(m, look(ctx).tri) }, value: { f: valueOn(m, c.num('value'), kind, (ctx) => look(ctx)) }
    }
  }
})
export function normalsAt(m: NonNullable<GeoSet['mesh']>, tri: ArrayLike<number>): Float32Array {
  const fn = FIELDS.normal.f(ctxOf({ mesh: m }, 'mesh', 'face')), of = trianglesOf(m).face, out = new Float32Array(tri.length * 3)
  for (let i = 0; i < tri.length; i++) if (tri[i] >= 0) for (let k = 0; k < 3; k++) out[i * 3 + k] = fn[of[tri[i]] * 3 + k]
  return out
}
/** A field of the target, read where each asking point landed. */
const valueOn = (m: NonNullable<GeoSet['mesh']>, v: NumVal, kind: NumKind, at: (ctx: Ctx) => { tri: Int32Array; bary: Float32Array }): FieldFn => (ctx) => {
  const { tri, bary } = at(ctx), d: Domain = v.c ? 'face' : 'corner', w = WIDTH[kind], out = valuesAt(m, runAll(v, ctxOf({ mesh: m }, 'mesh', d)), w, d, tri, bary)
  if (kind === 'bool') return out.map((x) => +(x > 0.5))
  if (kind === 'int') return out.map(Math.round)
  if (kind === 'rotation') for (let i = 0; i < tri.length; i++) { const l = Math.hypot(...out.subarray(i * 4, i * 4 + 4)); if (l) for (let k = 0; k < 4; k++) out[i * 4 + k] /= l; else out[i * 4 + 3] = 1 }
  return out
}
define({
  type: 'sample_surface', label: 'Read off a surface', group: S, note: 'The value a mesh has at the place nearest to each point: colour, height, which way it faces.', params: [dataKind()],
  inputs: [geo('target', 'Mesh'), typed('value', 'Value'), POINT], outputs: [typed('value', 'Value'), vec('normal', 'Way it faces')],
  run: (c) => {
    const m = surface(c), pv = c.num('position')
    const near = shared(c.key, (ctx) => {
      const p = run(pv, ctx), v = new Vector3(), tri = new Int32Array(ctx.n).fill(-1), bary = new Float32Array(ctx.n * 3)
      for (let i = 0; i < ctx.n; i++) { const h = nearestOn(m, v.set(p.d[i * p.s], p.d[i * p.s + 1], p.d[i * p.s + 2])); if (h) { tri[i] = h.tri; bary.set(weightsAt(m, h.tri, h.p), i * 3) } }
      return { tri, bary }
    })
    return { value: { f: valueOn(m, c.num('value'), c.p('data') as NumKind, near) }, normal: { f: (ctx) => normalsAt(m, near(ctx).tri) } }
  }
})
define({
  type: 'sample_index', label: 'Read by number', group: S, note: 'The value another geometry\'s point, face, curve or copy has, by its number.', params: [dataKind(), onDomain('point'), tick('wrap', 'Start again past the end')],
  inputs: [geo('target', 'Geometry'), typed('value', 'Value'), int('index', 'Number')], outputs: [typed('value', 'Value')],
  run: (c) => {
    const s = c.geo('target'), d = c.p<Domain>('domain'), kind = c.p('data') as NumKind, w = WIDTH[kind], comp = compFor(s, d), wrap = c.p<boolean>('wrap')
    if (!comp) return { value: constant(kind, undefined) }
    const src = ctxOf(s, comp, d), v = c.all('value', src)
    return { value: c.each(kind, ['index'], ([ix], n, out) => {
      for (let i = 0; i < n; i++) {
        const j = Math.round(ix.d[i * ix.s]), q = wrap ? ((j % src.n) + src.n) % src.n : Math.max(0, Math.min(src.n - 1, j))
        for (let k = 0; k < w; k++) out[i * w + k] = v[q * w + k]
      }
    }) }
  }
})
define({
  type: 'sample_nearest', label: 'Nearest number', group: S, note: 'The number of the nearest point (or face, curve point, copy) of another geometry.', params: [onDomain('point', ['point', 'face', 'instance'])], inputs: [geo('target', 'Geometry'), POINT], outputs: [int('index', 'Number')],
  run: (c) => {
    const s = c.geo('target'), d = c.p<Domain>('domain'), comp = compFor(s, d)
    if (!comp) throw new Error('There is nothing to be near to.')
    const cloud = cloudOf(FIELDS.position.f(ctxOf(s, comp, d)))
    if (!cloud) throw new Error('There is nothing to be near to.')
    return { index: c.each('int', ['position'], ([p], n, out) => { for (let i = 0; i < n; i++) out[i] = cloud.nearest(p.d[i * p.s], p.d[i * p.s + 1], p.d[i * p.s + 2])[0] }) }
  }
})
define({
  type: 'neighbours', label: 'Nearest neighbour', group: S, note: 'The number of the nearest other point of the same geometry, and how far off it is.', params: [], inputs: [], outputs: [int('index', 'Number'), num('distance', 'Distance')],
  run: (c) => {
    const find = shared(c.key, (ctx) => {
      const pos = FIELDS.position.f(ctx), cloud = cloudOf(pos), ix = none(ctx), d = none(ctx)
      if (cloud) for (let i = 0; i < ctx.n; i++) { const [j, x] = cloud.nearest(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], i); ix[i] = Math.max(0, j); d[i] = j < 0 ? 0 : x }
      return { ix, d }
    })
    return { index: { f: (ctx) => find(ctx).ix }, distance: { f: (ctx) => find(ctx).d } }
  }
})
define({
  type: 'inside', label: 'Inside', group: S, note: 'Picks points that are inside a closed mesh.', params: [], inputs: [geo('target', 'Of'), POINT], outputs: [yes('inside', 'Inside')],
  run: (c) => { const m = surface(c), v = new Vector3(); return { inside: c.each('bool', ['position'], ([p], n, out) => { for (let i = 0; i < n; i++) out[i] = +insideOf(m, v.set(p.d[i * p.s], p.d[i * p.s + 1], p.d[i * p.s + 2])) }) } }
})

export interface Cloud { pos: Float32Array; nearest: (x: number, y: number, z: number, skip?: number) => [number, number] }
/** Points in a grid of boxes, for finding the nearest quickly. */
export function cloudOf(pos: Float32Array): Cloud | null {
  const n = pos.length / 3
  if (!n) return null
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < n * 3; i++) { lo[i % 3] = Math.min(lo[i % 3], pos[i]); hi[i % 3] = Math.max(hi[i % 3], pos[i]) }
  const span = hi.map((h, k) => Math.max(1e-6, h - lo[k])), flat = span.filter((s) => s > Math.max(...span) * 1e-3)
  const cell = Math.max(1e-6, Math.pow(flat.reduce((a, b) => a * b, 1) / Math.max(1, n / 2), 1 / flat.length)), N = span.map((s) => Math.max(1, Math.min(256, Math.ceil(s / cell))))
  const size = Math.max(...span.map((s, k) => s / N[k])), q = (v: number, k: number): number => Math.max(0, Math.min(N[k] - 1, Math.floor((v - lo[k]) / size)))
  const start = new Uint32Array(N[0] * N[1] * N[2] + 1), of = new Uint32Array(n), list = new Uint32Array(n)
  for (let i = 0; i < n; i++) start[(of[i] = (q(pos[i * 3 + 2], 2) * N[1] + q(pos[i * 3 + 1], 1)) * N[0] + q(pos[i * 3], 0)) + 1]++
  for (let i = 1; i < start.length; i++) start[i] += start[i - 1]
  const fill = start.slice()
  for (let i = 0; i < n; i++) list[fill[of[i]]++] = i
  return {
    pos,
    nearest: (x, y, z, skip = -1) => {
      const cx = q(x, 0), cy = q(y, 1), cz = q(z, 2)
      // How far the asker is outside the grid: rings start counting from its edge.
      const out = Math.hypot(Math.max(lo[0] - x, 0, x - lo[0] - N[0] * size), Math.max(lo[1] - y, 0, y - lo[1] - N[1] * size), Math.max(lo[2] - z, 0, z - lo[2] - N[2] * size))
      let best = Infinity, hit = -1
      const last = Math.max(...N)
      for (let r = 0; r <= last; r++) {
        if (hit >= 0 && best <= Math.max(out, (r - 1) * size)) break
        for (let k = Math.max(0, cz - r); k <= Math.min(N[2] - 1, cz + r); k++) for (let j = Math.max(0, cy - r); j <= Math.min(N[1] - 1, cy + r); j++) {
          const edge = Math.abs(k - cz) === r || Math.abs(j - cy) === r
          for (let i = Math.max(0, cx - r); i <= Math.min(N[0] - 1, cx + r); i += edge || r === 0 ? 1 : Math.max(1, i === cx - r ? 2 * r : 1)) {
            if (!edge && Math.abs(i - cx) !== r) continue
            const b = (k * N[1] + j) * N[0] + i
            for (let p = start[b]; p < start[b + 1]; p++) {
              const o = list[p]
              if (o === skip) continue
              const d = Math.hypot(pos[o * 3] - x, pos[o * 3 + 1] - y, pos[o * 3 + 2] - z)
              if (d < best || (d === best && o < hit)) { best = d; hit = o }
            }
          }
        }
      }
      return [hit, best]
    }
  }
}

export { castData, type Outs }
