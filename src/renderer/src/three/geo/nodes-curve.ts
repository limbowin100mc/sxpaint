// Curves: making them, shaping them, and turning them into solid things.

import { Matrix4, Quaternion, Vector3 } from 'three'
import type { Font } from 'opentype.js'
import { count, curveOfPoint, joinCurves, joinSets, tidy, transformSet, WIDTH, withAttr, type Attr, type Domain, type GeoCurves, type GeoPoints, type GeoSet, type NumKind } from './data'
import { attrField, ctxOf, define, type Call } from './eval'
import { choose, dataKind, geo, int, num, overCurves, picks, rot, single, tick, txt, typed, vec, words, yes } from './kit'
import { curveOf, cutFiner, filled, filleted, frameTurns, framesOf, lengthsOf, lineOf, perCurve, pointsOf, resample, reversed, sampleLine, sweep, throughPoints, trimmed } from './curve'
import { edgesToCurves } from './mesh'

const C = 'Curves', K = 'Change curves', TAU = Math.PI * 2
const out = (c: GeoCurves): { geometry: GeoSet } => ({ geometry: tidy({ curves: c }) })
const px = { unit: 'px' }
const UP: Parameters<typeof choose> = ['plane', 'Lies', 'ground', [['ground', 'On the ground'], ['front', 'Facing you']]]
/** Flat points laid on the ground or stood up facing the viewer. */
const laid = (c: Call, pts: number[][]): number[] => pts.flatMap(([x, y]) => (c.p('plane') === 'front' ? [x, y, 0] : [x, 0, -y]))
const ring = (n: number, r: (i: number) => number, turn = 0): number[][] => Array.from({ length: n }, (_, i) => [Math.cos((i / n) * TAU + turn) * r(i), Math.sin((i / n) * TAU + turn) * r(i)])

define({
  type: 'curve_line', label: 'Line', group: C, note: 'A straight line between two places.', params: [], inputs: [single(vec('start', 'From', [0, 0, 0], px)), single(vec('end', 'To', [0, 200, 0], px)), single(int('points', 'Points', 2, { min: 2, max: 10000 }))], outputs: [geo('geometry', 'Curve')],
  run: (c) => { const a = c.three('start'), b = c.three('end'), n = Math.max(2, c.int('points')); return out(curveOf(Array.from({ length: n }, (_, i) => [0, 1, 2].map((k) => a[k] + ((b[k] - a[k]) * i) / (n - 1))).flat())) }
})
define({
  type: 'curve_circle', label: 'Circle', group: C, note: 'A closed ring; few points make a triangle, square or hexagon.', params: [choose(...UP)], inputs: [single(num('radius', 'Radius', 100, { ...px, min: 0 })), single(int('points', 'Points', 48, { min: 3, max: 10000 }))], outputs: [geo('geometry', 'Curve')],
  run: (c) => { const r = c.one('radius'); return out(curveOf(laid(c, ring(Math.max(3, c.int('points')), () => r)), true)) }
})
define({
  type: 'curve_arc', label: 'Arc', group: C, note: 'Part of a circle.', params: [choose(...UP)],
  inputs: [single(num('radius', 'Radius', 100, { ...px, min: 0 })), single(num('start', 'From', 0, { unit: '°' })), single(num('sweep', 'Through', 270, { unit: '°' })), single(int('points', 'Points', 32, { min: 2, max: 10000 }))], outputs: [geo('geometry', 'Curve')],
  run: (c) => { const r = c.one('radius'), n = Math.max(2, c.int('points')), a = (c.one('start') * Math.PI) / 180, s = (c.one('sweep') * Math.PI) / 180; return out(curveOf(laid(c, Array.from({ length: n }, (_, i) => { const t = a + (s * i) / (n - 1); return [Math.cos(t) * r, Math.sin(t) * r] })))) }
})
define({
  type: 'curve_spiral', label: 'Spiral', group: C, note: 'Winds round as it rises: springs, screw threads, stairs, coils.', params: [tick('reverse', 'Other way round')],
  inputs: [single(num('turns', 'Turns', 4, { min: 0 })), single(num('start_radius', 'Radius at the start', 80, px)), single(num('end_radius', 'Radius at the end', 80, px)), single(num('height', 'Height', 200, px)), single(int('points', 'Points per turn', 32, { min: 3, max: 1000 }))], outputs: [geo('geometry', 'Curve')],
  run: (c) => {
    const t = c.one('turns'), n = Math.max(2, Math.round(t * c.int('points')) + 1), a = c.one('start_radius'), b = c.one('end_radius'), h = c.one('height'), w = c.p<boolean>('reverse') ? -1 : 1
    return out(curveOf(Array.from({ length: n }, (_, i) => { const f = i / (n - 1), r = a + (b - a) * f, g = f * t * TAU * w; return [Math.cos(g) * r, (f - 0.5) * h, -Math.sin(g) * r] }).flat()))
  }
})
define({
  type: 'curve_star', label: 'Star', group: C, note: 'A closed star, or a cog outline.', params: [choose(...UP)], inputs: [single(int('points', 'Points', 5, { min: 3, max: 1000 })), single(num('inner', 'Inner radius', 50, px)), single(num('outer', 'Outer radius', 100, px)), single(num('twist', 'Twist', 0, { unit: '°' }))], outputs: [geo('geometry', 'Curve')],
  run: (c) => {
    const n = Math.max(3, c.int('points')), a = c.one('inner'), b = c.one('outer'), tw = (c.one('twist') * Math.PI) / 180
    return out(curveOf(laid(c, Array.from({ length: n * 2 }, (_, i) => { const t = (i / (n * 2)) * TAU + Math.PI / 2 + (i % 2 ? tw : 0), r = i % 2 ? a : b; return [Math.cos(t) * r, Math.sin(t) * r] })), true))
  }
})
define({
  type: 'curve_rectangle', label: 'Rectangle', group: C, note: 'A closed rectangle, with round corners if you like.', params: [choose(...UP)],
  inputs: [single(num('width', 'Width', 200, { ...px, min: 0 })), single(num('height', 'Height', 100, { ...px, min: 0 })), single(num('round', 'Round corners', 0, { ...px, min: 0 })), single(int('steps', 'Corner steps', 6, { min: 1, max: 64 }))], outputs: [geo('geometry', 'Curve')],
  run: (c) => {
    const w = c.one('width') / 2, h = c.one('height') / 2, r = c.one('round')
    const box = curveOf(laid(c, [[-w, -h], [w, -h], [w, h], [-w, h]]), true)
    return out(r > 0 ? filleted(box, () => r, c.int('steps')) : box)
  }
})
define({
  type: 'curve_bezier', label: 'Bend', group: C, note: 'One smooth bend from a place to another, pulled toward two more.', params: [],
  inputs: [single(vec('start', 'From', [-100, 0, 0], px)), single(vec('pull_start', 'Leaving toward', [-50, 100, 0], px)), single(vec('pull_end', 'Arriving from', [50, 100, 0], px)), single(vec('end', 'To', [100, 0, 0], px)), single(int('points', 'Points', 24, { min: 2, max: 1000 }))], outputs: [geo('geometry', 'Curve')],
  run: (c) => {
    const p = ['start', 'pull_start', 'pull_end', 'end'].map((k) => c.three(k)), n = Math.max(2, c.int('points'))
    return out(curveOf(Array.from({ length: n }, (_, i) => { const t = i / (n - 1), u = 1 - t; return [0, 1, 2].map((k) => u * u * u * p[0][k] + 3 * u * u * t * p[1][k] + 3 * u * t * t * p[2][k] + t * t * t * p[3][k]) }).flat()))
  }
})
define({
  type: 'curve_drawn', label: 'Points by hand', group: C, note: 'A curve through places you type in: "0 0 0, 100 50 0, 200 0 0". Two numbers a place are x and y.', params: [{ key: 'points', label: 'Places', kind: 'text', def: '-100 0 0, 0 80 0, 100 0 0' }, tick('smooth', 'Smooth', true), tick('closed', 'Closed')], inputs: [], outputs: [geo('geometry', 'Curve')],
  run: (c) => {
    const pts = c.p('points').split(/[,;\n]+/).map((s) => s.trim().split(/\s+/).map(Number)).filter((l) => l.length > 1)
    if (pts.length < 2 || pts.flat().some((x) => !Number.isFinite(x))) throw new Error('Type at least two places, like "0 0 0, 100 50 0".')
    const cv = curveOf(pts.flatMap((p) => [p[0], p[1], p[2] ?? 0]), c.p<boolean>('closed'))
    return out(c.p<boolean>('smooth') ? lineOf(perCurve(perCurve(cv, 'type', 1), 'resolution', 12)) : cv)
  }
})

// ── Shaping ──

const change = (type: string, label: string, note: string, inputs: ReturnType<typeof num>[], fn: (c: Call, cv: GeoCurves, own: GeoSet) => GeoCurves, params: Parameters<typeof define>[0]['params'] = []): void =>
  define({ type, label, group: K, note, params, inputs: [geo('geometry', 'Curve'), ...inputs], outputs: [geo('geometry', 'Curve')], run: (c) => ({ geometry: overCurves(c.geo(), (cv, own) => fn(c, cv, own)) }) })

change('resample', 'Even points', 'Spaces the points of a curve evenly: so many of them, or one every so often.', [int('count', 'Points', 24, { min: 1, when: (v) => v.mode === 'count' }), num('length', 'One every', 20, { ...px, min: 0.01, when: (v) => v.mode === 'length' })], (c, cv, own) => {
  const mode = c.p('mode') as 'count' | 'length' | 'keep'
  if (mode === 'keep') return lineOf(cv)
  const a = c.on(mode === 'count' ? 'count' : 'length', ctxOf(own, 'curves', 'curve'))
  return resample(cv, mode, (i) => a.d[i * a.s])
}, [choose('mode', 'By', 'count', [['count', 'Number'], ['length', 'Distance'], ['keep', 'As drawn']])])
change('trim', 'Trim', 'Keeps the part of a curve between two places: growing a vine, drawing a line on.', [num('start', 'From', 0), num('end', 'To', 1)], (c, cv, own) => {
  const ctx = ctxOf(own, 'curves', 'curve'), a = c.on('start', ctx), b = c.on('end', ctx)
  return trimmed(cv, c.p('mode') as 'factor' | 'length', (i) => a.d[i * a.s], (i) => b.d[i * b.s])
}, [choose('mode', 'Measured', 'factor', [['factor', 'As a share, 0 to 1'], ['length', 'In pixels']])])
change('fillet', 'Round corners', 'Rounds the corners of a curve with arcs.', [num('radius', 'Radius', 20, { ...px, min: 0 }), single(int('steps', 'Steps', 6, { min: 1, max: 64 }))], (c, cv) => {
  const line = lineOf(cv), r = c.on('radius', ctxOf({ curves: line }, 'curves', 'point'))
  return filleted(line, (p) => r.d[p * r.s], c.int('steps'))
})
change('reverse_curve', 'Turn round', 'Makes curves run the other way.', [picks()], (c, cv, own) => reversed(cv, c.picked('selection', ctxOf(own, 'curves', 'curve'))))
change('subdivide_curve', 'More points', 'Adds points along every piece of a curve.', [single(int('cuts', 'New points per piece', 1, { min: 0, max: 100 }))], (c, cv) => cutFiner(cv, c.int('cuts')))
change('smooth_curve', 'Smooth', 'Makes a curve run smoothly through its points instead of straight between them.', [single(int('steps', 'Steps per piece', 12, { min: 1, max: 256 }))], (c, cv) => {
  if (c.p('mode') === 'keep') return perCurve(perCurve(cv, 'type', 1), 'resolution', c.int('steps'))
  return lineOf(perCurve(perCurve(cv, 'type', 1), 'resolution', c.int('steps')))
}, [choose('mode', 'As', 'line', [['line', 'Many small pieces'], ['keep', 'A smooth curve with the same points']])])
const setOn = (type: string, label: string, name: string, domain: Domain, note: string, input: ReturnType<typeof num>): void => change(type, label, note, [picks(), input], (c, cv, own) => {
  const ctx = ctxOf(own, 'curves', domain), sel = c.picked('selection', ctx), v = c.all(input.name, ctx).slice()
  if (sel) { const was = attrField(ctx, name, 'float'); for (let i = 0; i < v.length; i++) if (!sel[i]) v[i] = was?.[i] ?? (name === 'radius' ? 1 : 0) }
  return withAttr(cv, name, { domain, kind: 'float', data: v })
})
setOn('set_curve_radius', 'Curve thickness', 'radius', 'point', 'How thick a curve is at each point; "Along the curve" makes it taper.', num('radius', 'Thickness', 1, { min: 0 }))
setOn('set_curve_tilt', 'Curve twist', 'tilt', 'point', 'Twists what is carried along a curve, in degrees at each point.', num('tilt', 'Twist', 0, { unit: '°' }))
change('set_curve_closed', 'Close curve', 'Joins the end of a curve to its start, or opens it again.', [picks(), yes('closed', 'Closed', true)], (c, cv, own) => {
  const ctx = ctxOf(own, 'curves', 'curve'), sel = c.picked('selection', ctx), v = c.on('closed', ctx)
  return { ...cv, closed: Uint8Array.from(cv.closed, (x, i) => (!sel || sel[i] ? +(v.d[i * v.s] > 0) : x)) }
})
change('curve_up', 'Curve up', 'How things carried along a curve stand: turning as little as they can, or staying upright.', [], (c, cv) => perCurve(cv, 'upright', c.p('mode') === 'upright' ? 1 : 0), [choose('mode', 'Up', 'upright', [['upright', 'Stay upright'], ['least', 'Turn the least']])])

// ── Curves into other things ──

define({
  type: 'curve_to_mesh', label: 'Curve to mesh', group: K, marks: true, note: 'Carries a profile along a curve: pipes, rails, frames, ribbons, mouldings. With no profile it makes a round tube.', params: [tick('caps', 'Close the ends', true)],
  inputs: [geo('geometry', 'Curve'), geo('profile', 'Profile'), single(num('radius', 'Tube radius', 5, { ...px, min: 0 })), single(int('sides', 'Tube sides', 12, { min: 3, max: 256 })), num('scale', 'Size along it', 1)], outputs: [geo(), yes('ends', 'The ends')],
  run: (c) => {
    const prof = c.has('profile') ? c.geo('profile').curves : { ...curveOf(ring(Math.max(3, c.int('sides')), () => c.one('radius')).flatMap(([x, y]) => [x, y, 0]), true) }
    if (!prof) throw new Error('The profile isn\'t a curve.')
    const name = c.mark('ends'), done = new Map<GeoSet, GeoSet>()
    const go = (s: GeoSet): GeoSet => {
      const was = done.get(s)
      if (was) return was
      let mesh = s.mesh
      if (s.curves) {
        const line = lineOf(s.curves), k = c.on('scale', ctxOf({ curves: line }, 'curves', 'point')), r = sweep(line, prof, c.p<boolean>('caps'), (p) => k.d[p * k.s])
        const made = r.mesh && c.wants('ends') ? withAttr(r.mesh, name, { domain: 'face', kind: 'bool', data: Float32Array.from(r.caps) }) : r.mesh
        mesh = joinSets([{ mesh: s.mesh }, { mesh: made }]).mesh
      }
      const o: GeoSet = tidy({ ...s, curves: undefined, mesh, ...(s.instances ? { instances: { ...s.instances, refs: s.instances.refs.map(go) } } : {}) })
      done.set(s, o)
      return o
    }
    return { geometry: go(c.geo()), ends: { attr: name } }
  }
})
define({
  type: 'fill_curve', label: 'Fill', group: K, note: 'Faces inside closed curves; a curve inside another cuts a hole.', params: [choose('mode', 'With', 'one', [['one', 'One face where it can'], ['triangles', 'Triangles']])], inputs: [geo('geometry', 'Curve')], outputs: [geo()],
  run: (c) => {
    const go = (s: GeoSet): GeoSet => tidy({ ...s, curves: undefined, mesh: s.curves ? joinSets([{ mesh: s.mesh }, { mesh: filled(s.curves, c.p('mode') === 'one') }]).mesh : s.mesh, ...(s.instances ? { instances: { ...s.instances, refs: s.instances.refs.map(go) } } : {}) })
    return { geometry: go(c.geo()) }
  }
})
define({
  type: 'curve_to_points', label: 'Curve to points', group: K, marks: true, note: 'Points along a curve, with the turn that makes things follow it.', params: [choose('mode', 'Points', 'count', [['count', 'So many'], ['length', 'One every'], ['keep', 'Its own']])],
  inputs: [geo('geometry', 'Curve'), int('count', 'Points', 12, { min: 1, when: (v) => v.mode === 'count' }), num('length', 'One every', 40, { ...px, min: 0.01, when: (v) => v.mode === 'length' })], outputs: [geo('geometry', 'Points'), rot('rotation', 'Turn'), vec('tangent', 'Direction'), vec('normal', 'Up')],
  run: (c) => {
    const cv = c.geo().curves
    if (!cv) return {}
    const mode = c.p('mode') as 'count' | 'length' | 'keep', a = mode === 'keep' ? null : c.on(mode === 'count' ? 'count' : 'length', ctxOf({ curves: cv }, 'curves', 'curve'))
    const line = lineOf(cv), even = resample(line, mode, (i) => a!.d[i * a!.s]), f = framesOf(even)
    // Directions come from the whole line, not from the few points left of it.
    const l = lengthsOf(line), of = curveOfPoint(even), tan = f.tangent.slice(), nor = f.normal.slice(), n = even.pos.length / 3
    let turns = frameTurns(even)
    if (mode !== 'keep') {
      const starts = new Map<number, number>(), m = new Matrix4(), q = new Quaternion()
      turns = new Float32Array(n * 4)
      for (let p = 0; p < n; p++) {
        const i = of[p], k = p - (starts.get(i) ?? (starts.set(i, p), p)), cnt = even.counts[i], s = sampleLine(line, i, cnt < 2 ? 0 : (k / (even.closed[i] ? cnt : cnt - 1)) * l.total[i])
        s.n.addScaledVector(s.t, -s.n.dot(s.t)).normalize()
        s.t.toArray(tan, p * 3)
        s.n.toArray(nor, p * 3)
        q.setFromRotationMatrix(m.makeBasis(s.t, s.n, new Vector3().crossVectors(s.t, s.n))).toArray(turns, p * 4)
      }
    }
    let pts: GeoPoints = pointsOf(even)
    const put = (o: string, kind: NumKind, data: Float32Array): void => { if (c.wants(o)) pts = withAttr(pts, c.mark(o), { domain: 'point', kind, data }) }
    put('rotation', 'rotation', turns)
    put('tangent', 'vector', tan)
    pts = withAttr(pts, 'normal', { domain: 'point', kind: 'vector', data: nor })
    return { geometry: { points: pts }, rotation: { attr: c.mark('rotation') }, tangent: { attr: c.mark('tangent') }, normal: { attr: 'normal' } }
  }
})
define({
  type: 'sample_curve', label: 'Place along a curve', group: K, note: 'Where a place along a curve is, which way it runs there and what is up.', params: [choose('mode', 'Measured', 'factor', [['factor', 'As a share, 0 to 1'], ['length', 'In pixels']]), dataKind()],
  inputs: [geo('curve', 'Curve'), num('at', 'Place', 0.5), int('index', 'Which curve', 0, { min: 0 }), typed('value', 'Value to read there')], outputs: [vec('position', 'Position'), vec('tangent', 'Direction'), vec('normal', 'Up'), rot('rotation', 'Turn'), typed('value', 'Value')],
  run: (c) => {
    const cv = c.geo('curve').curves
    if (!cv) throw new Error('That isn\'t a curve.')
    const line = lineOf(cv), l = lengthsOf(line), share = c.p('mode') === 'factor', kind = c.p('data') as NumKind, w = WIDTH[kind], vals = c.wants('value') ? c.all('value', ctxOf({ curves: line }, 'curves', 'point')) : null
    const make = (k: NumKind, get: (s: ReturnType<typeof sampleLine>, o: Float32Array, at: number) => void): ReturnType<Call['each']> => c.each(k, ['at', 'index'], ([a, ix], n, o) => {
      for (let i = 0; i < n; i++) {
        const j = Math.max(0, Math.min(line.counts.length - 1, Math.round(ix.d[i * ix.s])))
        get(sampleLine(line, j, a.d[i * a.s] * (share ? l.total[j] : 1)), o, i * WIDTH[k])
      }
    })
    const m = new Matrix4()
    return {
      position: make('vector', (s, o, i) => void s.p.toArray(o, i)), tangent: make('vector', (s, o, i) => void s.t.toArray(o, i)), normal: make('vector', (s, o, i) => void s.n.toArray(o, i)),
      rotation: make('rotation', (s, o, i) => { s.n.addScaledVector(s.t, -s.n.dot(s.t)).normalize(); new Quaternion().setFromRotationMatrix(m.makeBasis(s.t, s.n, new Vector3().crossVectors(s.t, s.n))).toArray(o as unknown as number[], i) }),
      ...(vals ? { value: make(kind, (s, o, i) => { for (let k = 0; k < w; k++) o[i + k] = vals[s.a * w + k] * (1 - s.k) + vals[s.b * w + k] * s.k }) } : {})
    }
  }
})
define({
  type: 'curve_length', label: 'Curve length', group: K, note: 'How long the curves are, all together.', params: [], inputs: [geo('geometry', 'Curve')], outputs: [num('length', 'Length')],
  run: (c) => { const cv = c.geo().curves; return { length: cv ? lengthsOf(lineOf(cv)).total.reduce((a, b) => a + b, 0) : 0 } }
})
define({
  type: 'points_to_curves', label: 'Points to curves', group: K, note: 'Runs a curve through points: one for each group number, in order of a value.', params: [tick('closed', 'Closed')], inputs: [geo('geometry', 'Points'), int('group', 'Group'), num('order', 'In order of', 0)], outputs: [geo('geometry', 'Curves')],
  run: (c) => {
    const s = c.geo(), p: GeoPoints | undefined = s.points ?? (s.mesh ? { pos: s.mesh.pos, attrs: new Map([...s.mesh.attrs].filter(([, a]) => a.domain === 'point')) } : undefined)
    if (!p) return {}
    const ctx = ctxOf({ points: p }, 'points', 'point'), g = c.all('group', ctx), o = c.all('order', ctx), order = [...count(ctx.n)].sort((a, b) => g[a] - g[b] || o[a] - o[b] || a - b), counts: number[] = []
    order.forEach((x, i) => { if (!i || g[x] !== g[order[i - 1]]) counts.push(1); else counts[counts.length - 1]++ })
    return out(throughPoints(p, order, counts, c.p<boolean>('closed')))
  }
})
define({
  type: 'edges_to_curves', label: 'Edges to curves', group: K, note: 'The picked edges of a mesh as curves: wire frames, trims, seams.', params: [], inputs: [geo('geometry', 'Mesh'), picks()], outputs: [geo('geometry', 'Curves')],
  run: (c) => { const m = c.geo().mesh; return m ? out(edgesToCurves(m, c.picked('selection', ctxOf({ mesh: m }, 'mesh', 'edge')))) : {} }
})

// ── Text ──

/** A letter's outlines, y up, at a size of one, as closed Bézier curves. */
const letters = new WeakMap<Font, Map<number, { curves?: GeoCurves; advance: number }>>()
type Cmd = { type: string; x: number; y: number; x1: number; y1: number; x2: number; y2: number }
function letter(font: Font, glyph: { index: number; advanceWidth?: number; getPath(x: number, y: number, size: number): unknown }): { curves?: GeoCurves; advance: number } {
  let map = letters.get(font)
  if (!map) letters.set(font, (map = new Map()))
  const was = map.get(glyph.index)
  if (was) return was
  const S = 1000, list: GeoCurves[] = []
  let p: number[][] = [], hi: number[][] = [], ho: number[][] = []
  const close = (): void => {
    const n = p.length - 1
    if (n > 0 && Math.hypot(p[n][0] - p[0][0], p[n][1] - p[0][1]) < 1e-3) { hi[0] = hi[n]; p.pop(); hi.pop(); ho.pop() }
    if (p.length > 1) {
      const f = (l: number[][]): Float32Array => Float32Array.from(l.flatMap(([x, y]) => [x / S, -y / S, 0]))
      list.push({ pos: f(p), counts: Uint32Array.of(p.length), closed: Uint8Array.of(1), attrs: new Map<string, Attr>([['in', { domain: 'point', kind: 'vector', data: f(hi) }], ['out', { domain: 'point', kind: 'vector', data: f(ho) }], ['type', { domain: 'curve', kind: 'float', data: Float32Array.of(2) }]]) })
    }
    p = []; hi = []; ho = []
  }
  for (const k of (glyph.getPath(0, 0, S) as { commands: Cmd[] }).commands) {
    if (k.type === 'Z') { close(); continue }
    if (k.type === 'M') { if (p.length) close(); p.push([k.x, k.y]); hi.push([0, 0]); ho.push([0, 0]); continue }
    const a = p[p.length - 1]
    if (k.type === 'L') { ho[ho.length - 1] = [(k.x - a[0]) / 3, (k.y - a[1]) / 3]; hi.push([(a[0] - k.x) / 3, (a[1] - k.y) / 3]) }
    else if (k.type === 'C') { ho[ho.length - 1] = [k.x1 - a[0], k.y1 - a[1]]; hi.push([k.x2 - k.x, k.y2 - k.y]) }
    else { ho[ho.length - 1] = [((k.x1 - a[0]) * 2) / 3, ((k.y1 - a[1]) * 2) / 3]; hi.push([((k.x1 - k.x) * 2) / 3, ((k.y1 - k.y) * 2) / 3]) }
    p.push([k.x, k.y])
    ho.push([0, 0])
  }
  if (p.length) close()
  const o = { curves: joinCurves(list), advance: (glyph.advanceWidth ?? 0) / ((font as unknown as { unitsPerEm: number }).unitsPerEm || 1000) }
  map.set(glyph.index, o)
  return o
}
define({
  type: 'text_curves', label: 'Text', group: 'Text', marks: true, note: 'Letters as curves standing up facing you: fill them, then extrude. As copies, each letter can move on its own.',
  params: [words('font', 'Font'), choose('align', 'Lines', 'center', [['left', 'Left'], ['center', 'Centred'], ['right', 'Right']]), choose('as', 'As', 'curves', [['curves', 'Curves'], ['letters', 'One copy per letter']])],
  inputs: [txt('text', 'Text', 'sxpaint'), single(num('size', 'Size', 100, { ...px, min: 0.1 })), single(num('spacing', 'Letter spacing', 0)), single(num('line_height', 'Line height', 1.15)), single(int('detail', 'Curve steps', 8, { min: 1, max: 64 }))], outputs: [geo('geometry', 'Letters'), int('letter', 'Letter number'), int('line', 'Line number'), num('width', 'Width')],
  stamp: (c) => `${c.p('font')}:${c.env.font(c.p('font')) ? 1 : 0}`,
  run: (c) => {
    const font = c.env.font(c.p('font')) as unknown as (Font & { stringToGlyphs(s: string): { index: number; advanceWidth?: number; getPath(x: number, y: number, size: number): unknown }[]; getKerningValue(a: unknown, b: unknown): number; unitsPerEm: number }) | null
    if (!font) throw new Error(c.p('font') ? `The font "${c.p('font')}" isn't ready, or couldn't be found.` : 'The font isn\'t ready yet.')
    const size = c.one('size'), sp = c.one('spacing'), lh = c.one('line_height'), lines = c.str('text').replace(/\\n/g, '\n').split('\n'), detail = c.int('detail')
    const refs: GeoSet[] = [], refOf = new Map<GeoCurves, number>(), ref: number[] = [], mats: number[] = [], lineOfIt: number[] = []
    const rows = lines.map((l) => {
      let x = 0
      const gs = font.stringToGlyphs(l), put: { g: { curves?: GeoCurves }; x: number; w: number }[] = []
      gs.forEach((g, i) => { const o = letter(font, g); put.push({ g: o, x, w: o.advance }); x += o.advance + (i + 1 < gs.length ? font.getKerningValue(g, gs[i + 1]) / font.unitsPerEm + sp : 0) })
      return { put, w: x }
    })
    const widest = Math.max(0, ...rows.map((r) => r.w)), align = c.p('align'), tall = (rows.length - 1) * lh
    rows.forEach((r, j) => {
      const x0 = align === 'left' ? -widest / 2 : align === 'right' ? widest / 2 - r.w : -r.w / 2
      for (const { g, x } of r.put) {
        if (!g.curves) continue
        let k = refOf.get(g.curves)
        if (k === undefined) { refOf.set(g.curves, (k = refs.length)); refs.push({ curves: lineOf(perCurve(g.curves, 'resolution', detail)) }) }
        ref.push(k)
        lineOfIt.push(j)
        // Capitals of a single line stand about the middle.
        mats.push(...new Matrix4().compose(new Vector3((x0 + x) * size, (tall / 2 - j * lh - 0.35) * size, 0), new Quaternion(), new Vector3(size, size, size)).elements)
      }
    })
    const inst = { refs, ref: Uint32Array.from(ref), mat: Float32Array.from(mats), attrs: new Map<string, Attr>([[c.mark('letter'), { domain: 'instance', kind: 'int', data: Float32Array.from(ref, (_, i) => i) }], [c.mark('line'), { domain: 'instance', kind: 'int', data: Float32Array.from(lineOfIt) }]]) }
    let g: GeoSet = tidy({ instances: inst })
    if (c.p('as') === 'curves' && g.instances) {
      const list = ref.map((k, i) => {
        const cv = transformSet(refs[k], new Matrix4().fromArray(inst.mat, i * 16)).curves!, one = (v: number): Attr => ({ domain: 'curve', kind: 'int', data: new Float32Array(cv.counts.length).fill(v) })
        return withAttr(withAttr(cv, c.mark('letter'), one(i)), c.mark('line'), one(lineOfIt[i]))
      })
      g = { curves: joinCurves(list) }
    }
    return { geometry: g, letter: { attr: c.mark('letter') }, line: { attr: c.mark('line') }, width: widest * size }
  }
})
const T = 'Text'
define({ type: 'join_text', label: 'Join text', group: T, note: 'Two pieces of text, one after the other.', params: [], inputs: [txt('a', 'First'), txt('b', 'Then'), txt('between', 'Between')], outputs: [txt('text', 'Text')], run: (c) => ({ text: c.str('a') + c.str('between') + c.str('b') }) })
define({ type: 'value_to_text', label: 'Number to text', group: T, note: 'Writes a number out: counters, clocks, scales.', params: [], inputs: [single(num('value', 'Number')), single(int('decimals', 'Decimals', 0, { min: 0, max: 10 })), single(int('digits', 'At least digits', 0, { min: 0, max: 20 }))], outputs: [txt('text', 'Text')], run: (c) => { const v = c.one('value'), s = Math.abs(v).toFixed(Math.max(0, Math.min(10, c.int('decimals')))), [a, b] = s.split('.'); return { text: `${v < 0 && Number(s) ? '-' : ''}${a.padStart(Math.min(20, c.int('digits')), '0')}${b ? `.${b}` : ''}` } } })
define({ type: 'slice_text', label: 'Part of text', group: T, note: 'Some letters out of a text: typing it on.', params: [], inputs: [txt('text', 'Text'), single(int('start', 'From', 0, { min: 0 })), single(int('length', 'Letters', 10, { min: 0 }))], outputs: [txt('text', 'Text')], run: (c) => ({ text: [...c.str('text')].slice(c.int('start'), c.int('start') + Math.max(0, c.int('length'))).join('') }) })
define({ type: 'replace_text', label: 'Replace in text', group: T, note: 'Swaps every find for something else.', params: [], inputs: [txt('text', 'Text'), txt('find', 'Find'), txt('replace', 'With')], outputs: [txt('text', 'Text')], run: (c) => ({ text: c.str('find') ? c.str('text').split(c.str('find')).join(c.str('replace')) : c.str('text') }) })
define({ type: 'text_length', label: 'Text length', group: T, note: 'How many letters a text has.', params: [], inputs: [txt('text', 'Text')], outputs: [int('length', 'Letters')], run: (c) => ({ length: [...c.str('text')].length }) })

