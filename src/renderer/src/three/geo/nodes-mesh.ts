// Ready shapes, and the steps that model a mesh.

import { Matrix4, Quaternion, Vector3 } from 'three'
import { count, edgesOf, faceNormalsOf, faceOfCorner, flipFaces, joinSets, movedMesh, realize, tidy, transformSet, withAttr, type GeoMesh, type GeoSet } from './data'
import { attrField, ctxOf, define, run, type Arg, type Call } from './eval'
import { choose, col, compsWith, faceFlags, geo, int, num, onDomain, overMeshes, picks, setAttr, single, tick, vec, yes, obj, words } from './kit'
import {
  bevelMesh, blobMesh, booleanMesh, boxMesh, decimated, discMesh, dualMesh, evenOffsets, extrudeEdges, gridMesh, icoSphere, insetOffsets, liftFaces, relaxed, remeshed, scaleParts, solidify, splitEdges, cutToSize, subdivideMesh, torusMesh, triangulated, tubeMesh, uvSphere, weld, withFlatUv, type SolidOp
} from './mesh'
import { frameTurns, lineOf, resample } from './curve'
import { lookId } from './looks'
import type { Domain } from './data'

const M = 'Shapes', E = 'Model a mesh', X = 'Materials', px = { unit: 'px' }
const len = (name: string, label: string, def: number): ReturnType<typeof num> => single(num(name, label, def, { ...px, min: 0 }))
const cnt = (name: string, label: string, def: number, min = 1, max = 2000): ReturnType<typeof num> => single(int(name, label, def, { min, max }))
const mesh = (m: GeoMesh): { geometry: GeoSet } => ({ geometry: { mesh: m } })
const at = (a: Arg, i: number, k = 0): number => a.d[i * a.s + k]

// ── Shapes ──

define({
  type: 'cube', label: 'Box', group: M, note: 'A box, cut into as many faces as you like.', params: [], inputs: [single(vec('size', 'Size', [100, 100, 100], px)), cnt('cuts_x', 'Faces across', 1), cnt('cuts_y', 'Faces up', 1), cnt('cuts_z', 'Faces deep', 1)], outputs: [geo()],
  run: (c) => { const s = c.three('size'), n = (k: string): number => Math.max(1, c.int(k)); return mesh(boxMesh(s[0], s[1], s[2], n('cuts_x'), n('cuts_y'), n('cuts_z'))) }
})
const ENDS = choose('ends', 'Ends', 'ngon', [['ngon', 'One face'], ['fan', 'Triangles'], ['none', 'Open']])
const tube = (type: string, label: string, note: string, cone: boolean): void => define({
  type, label, group: M, note, marks: true, params: [ENDS],
  inputs: [...(cone ? [len('bottom', 'Radius at the bottom', 60), len('top', 'Radius at the top', 0)] : [len('radius', 'Radius', 50)]), len('height', 'Height', 120), cnt('sides', 'Sides', 32, 3), cnt('rings', 'Rows', 1)], outputs: [geo(), yes('side', 'Sides'), yes('top', 'Top'), yes('bottom', 'Bottom')],
  run: (c) => {
    const { mesh: m, part } = tubeMesh(c.one(cone ? 'bottom' : 'radius'), c.one(cone ? 'top' : 'radius'), c.one('height'), c.int('sides'), c.int('rings'), c.p('ends') as 'ngon')
    let g = m
    for (const o of ['side', 'top', 'bottom']) if (c.wants(o)) g = faceFlags(g, c.mark(o), Uint8Array.from(m.counts, (_, f) => +(part(f) === o)))
    return { geometry: { mesh: g }, side: { attr: c.mark('side') }, top: { attr: c.mark('top') }, bottom: { attr: c.mark('bottom') } }
  }
})
tube('cylinder', 'Cylinder', 'An upright cylinder.', false)
tube('cone', 'Cone', 'An upright cone, or a cylinder that narrows.', true)
define({ type: 'sphere', label: 'Ball', group: M, note: 'A ball of rows and columns, like a globe.', params: [], inputs: [len('radius', 'Radius', 50), cnt('segments', 'Round', 32, 3), cnt('rings', 'Rows', 16, 2)], outputs: [geo()], run: (c) => mesh(uvSphere(c.one('radius'), c.int('segments'), c.int('rings'))) })
define({ type: 'ico_sphere', label: 'Even ball', group: M, note: 'A ball of even triangles: best for rocks and planets.', params: [], inputs: [len('radius', 'Radius', 50), cnt('detail', 'Detail', 2, 0, 7)], outputs: [geo()], run: (c) => mesh(icoSphere(c.one('radius'), c.int('detail'))) })
define({ type: 'grid', label: 'Grid', group: M, note: 'A flat sheet on the ground, facing up: terrain, cloth, tiles.', params: [], inputs: [len('width', 'Width', 400), len('depth', 'Depth', 400), cnt('cuts_x', 'Faces across', 10), cnt('cuts_z', 'Faces deep', 10)], outputs: [geo()], run: (c) => mesh(gridMesh(c.one('width'), c.one('depth'), c.int('cuts_x'), c.int('cuts_z'))) })
define({ type: 'disc', label: 'Disc', group: M, note: 'A flat round face on the ground.', params: [choose('fill', 'With', 'ngon', [['ngon', 'One face'], ['fan', 'Triangles']])], inputs: [len('radius', 'Radius', 50), cnt('sides', 'Sides', 32, 3)], outputs: [geo()], run: (c) => mesh(discMesh(c.one('radius'), c.int('sides'), c.p('fill') === 'fan')) })
define({ type: 'torus', label: 'Ring', group: M, note: 'A ring lying flat.', params: [], inputs: [len('radius', 'Radius', 60), len('thickness', 'Thickness', 15), cnt('segments', 'Round', 48, 3), cnt('sides', 'Sides', 16, 3)], outputs: [geo()], run: (c) => mesh(torusMesh(c.one('radius'), c.one('thickness'), c.int('segments'), c.int('sides'))) })

// ── Modelling ──

define({
  type: 'extrude', label: 'Extrude', group: E, marks: true, note: 'Pulls faces out with walls round them: whole patches, every face alone, or open edges.',
  params: [choose('mode', 'Pull out', 'region', [['region', 'Patches together'], ['faces', 'Each face alone'], ['edges', 'Edges']]), tick('back', 'Keep a back, for a flat sheet', false, (v) => v.mode !== 'edges')],
  inputs: [geo('geometry', 'Mesh'), picks(), num('distance', 'By', 20, px), vec('direction', 'Along', undefined, { implicit: 'normal' })], outputs: [geo('geometry', 'Mesh'), yes('top', 'New ends'), yes('side', 'New sides')],
  run: (c) => {
    const mode = c.p('mode'), back = c.p<boolean>('back'), given = c.has('direction') || c.node.values?.direction !== undefined
    const g = overMeshes(c.geo(), (m, own) => {
      if (!m.counts.length) return m
      if (mode === 'edges') {
        const ctx = ctxOf(own, 'mesh', 'edge'), e = edgesOf(m), all = c.picked('selection', ctx)
        // Nothing picked by hand means the open rim.
        const sel = all ?? Uint8Array.from({ length: e.count }, (_, i) => +(e.f1[i] < 0)), pc = ctxOf(own, 'mesh', 'point'), d = c.on('distance', pc), dir = c.on('direction', pc), off = new Float32Array(m.pos.length)
        for (let v = 0; v < pc.n; v++) for (let k = 0; k < 3; k++) off[v * 3 + k] = at(dir, v, k) * at(d, v)
        return tag(c, extrudeEdges(m, sel, off))
      }
      const fc = ctxOf(own, 'mesh', 'face'), sel = c.picked('selection', fc)
      if (mode === 'faces') {
        const d = c.on('distance', fc), dir = c.on('direction', fc), of = faceOfCorner(m), off = new Float32Array(m.verts.length * 3)
        for (let k = 0; k < of.length; k++) for (let i = 0; i < 3; i++) off[k * 3 + i] = at(dir, of[k], i) * at(d, of[k])
        return tag(c, liftFaces(m, sel, 'face', off, { back }))
      }
      const pc = ctxOf(own, 'mesh', 'point'), d = c.on('distance', pc)
      let off: Float32Array
      if (given) { const dir = c.on('direction', pc); off = new Float32Array(m.pos.length); for (let v = 0; v < pc.n; v++) for (let k = 0; k < 3; k++) off[v * 3 + k] = at(dir, v, k) * at(d, v) } else off = evenOffsets(m, sel, (v) => at(d, v))
      return tag(c, liftFaces(m, sel, 'region', off, { back }))
    })
    return { geometry: g, top: { attr: c.mark('top') }, side: { attr: c.mark('side') } }
  }
})
function tag(c: Call, r: { mesh: GeoMesh; top: Uint8Array; side: Uint8Array }): GeoMesh {
  let m = r.mesh
  if (c.wants('top')) m = faceFlags(m, c.mark('top'), r.top)
  if (c.wants('side')) m = faceFlags(m, c.mark('side'), r.side)
  return m
}
define({
  type: 'inset', label: 'Inset', group: E, marks: true, note: 'A smaller face inside each face or patch, and its rim: panels, window frames, tiles.', params: [choose('mode', 'Of', 'faces', [['faces', 'Each face alone'], ['region', 'Patches together']])],
  inputs: [geo('geometry', 'Mesh'), picks(), num('amount', 'In by', 10, px), num('depth', 'And out by', 0, px)], outputs: [geo('geometry', 'Mesh'), yes('top', 'Inner faces'), yes('side', 'Rim')],
  run: (c) => ({
    geometry: overMeshes(c.geo(), (m, own) => {
      const ctx = ctxOf(own, 'mesh', 'face'), sel = c.picked('selection', ctx), a = c.on('amount', ctx), d = c.on('depth', ctx), per = c.p('mode') === 'faces' ? 'face' : 'region'
      return m.counts.length ? tag(c, liftFaces(m, sel, per, insetOffsets(m, sel, per, (f) => at(a, f), (f) => at(d, f)), { flat: true })) : m
    }), top: { attr: c.mark('top') }, side: { attr: c.mark('side') }
  })
})
define({
  type: 'bevel', label: 'Bevel', group: E, marks: true, note: 'Rounds or cuts edges so they catch the light. With nothing picked it takes every edge sharper than the angle.', params: [],
  inputs: [geo('geometry', 'Mesh'), picks(), single(num('width', 'Width', 5, { ...px, min: 0 })), single(int('segments', 'Steps', 3, { min: 1, max: 16 })), single(num('angle', 'Sharper than', 30, { unit: '°', min: 0, max: 180 }))], outputs: [geo('geometry', 'Mesh'), yes('side', 'New faces')],
  run: (c) => ({
    geometry: overMeshes(c.geo(), (m, own) => {
      if (!m.counts.length) return m
      const sel = c.picked('selection', ctxOf(own, 'mesh', 'edge')), e = edgesOf(m), fn = faceNormalsOf(m), lim = Math.cos((c.one('angle') * Math.PI) / 180), a = new Vector3(), b = new Vector3()
      const pick = Uint8Array.from({ length: e.count }, (_, i) => +(e.f1[i] >= 0 && (!sel || sel[i] === 1) && a.fromArray(fn, e.f0[i] * 3).normalize().dot(b.fromArray(fn, e.f1[i] * 3).normalize()) < lim - 1e-6))
      const r = bevelMesh(m, pick, c.one('width'), c.int('segments'))
      if (r.narrowed) c.warn(`Made ${Math.round(r.width * 10) / 10} px wide: more doesn't fit the shortest edges.`)
      return c.wants('side') ? faceFlags(r.mesh, c.mark('side'), r.fresh) : r.mesh
    }), side: { attr: c.mark('side') }
  })
})
const step = (type: string, label: string, note: string, inputs: ReturnType<typeof num>[], fn: (c: Call, m: GeoMesh, own: GeoSet) => GeoMesh, params: Parameters<typeof define>[0]['params'] = [], group = E): void =>
  define({ type, label, group, note, params, inputs: [geo('geometry', 'Mesh'), ...inputs], outputs: [geo('geometry', 'Mesh')], run: (c) => ({ geometry: overMeshes(c.geo(), (m, own) => fn(c, m, own)) }) })

step('subdivide', 'Cut finer', 'Cuts every face into smaller ones without changing the shape.', [single(int('levels', 'Times', 1, { min: 0, max: 7, when: (v) => v.mode !== 'size' })), single(num('size', 'Size', 20, { ...px, min: 0.1, when: (v) => v.mode === 'size' }))], (c, m) => (c.p('mode') === 'size' ? cutToSize(m, c.one('size')) : subdivideMesh(m, c.int('levels'), false)), [choose('mode', 'By', 'times', [['times', 'Halving'], ['size', 'Size of the pieces']])])
step('subdivision_surface', 'Smooth surface', 'Rounds a coarse mesh into a smooth one; creased edges stay sharp.', [cnt('levels', 'Times', 2, 0, 6)], (c, m) => subdivideMesh(m, c.int('levels'), true))
step('triangulate', 'Triangles', 'Cuts every face into triangles.', [], (_, m) => triangulated(m))
step('dual', 'Honeycomb', 'A face round every point: triangles become hexagons.', [], (_, m) => dualMesh(m))
step('flip_faces', 'Flip faces', 'Turns faces inside out.', [picks()], (c, m, own) => { const s = c.picked('selection', ctxOf(own, 'mesh', 'face')); return flipFaces(m, s ? (f) => s[f] === 1 : undefined) })
step('split_edges', 'Cut apart', 'Cuts the mesh along edges, so the parts can move away from each other.', [picks()], (c, m, own) => splitEdges(m, c.picked('selection', ctxOf(own, 'mesh', 'edge'))))
step('scale_faces', 'Size of faces', 'Shrinks or grows each patch of picked faces about its own middle.', [picks(), num('scale', 'Size', 0.8), single(vec('axis', 'Only along', [0, 1, 0], { when: (v) => v.mode === 'axis' }))], (c, m, own) => {
  const ctx = ctxOf(own, 'mesh', 'face'), k = c.on('scale', ctx)
  return scaleParts(m, c.picked('selection', ctx), (f) => at(k, f), c.p('mode') === 'axis' ? new Vector3(...c.three('axis')).normalize() : null)
}, [choose('mode', 'Grow', 'all', [['all', 'Every way'], ['axis', 'Along one direction']])])
step('smooth_shade', 'Shading', 'Edges flatter than this look round, sharper ones keep their edge. 0 shows every face, 180 none.', [picks(), num('angle', 'Up to', 40, { unit: '°', min: 0, max: 180 })], (c, m, own) => {
  const ctx = ctxOf(own, 'mesh', 'face'), sel = c.picked('selection', ctx), a = c.on('angle', ctx), was = m.attrs.get('smooth')?.data
  return withAttr(m, 'smooth', { domain: 'face', kind: 'float', data: Float32Array.from({ length: ctx.n }, (_, f) => (!sel || sel[f] ? at(a, f) : was?.[f] ?? 30)) })
})
step('crease', 'Crease edges', 'Keeps edges sharp when the surface is smoothed: 0 soft, 1 sharp.', [picks(), num('amount', 'Sharpness', 1, { min: 0, max: 1 })], (c, m, own) => {
  const ctx = ctxOf(own, 'mesh', 'edge'), sel = c.picked('selection', ctx), a = c.on('amount', ctx), was = m.attrs.get('crease')?.data
  return withAttr(m, 'crease', { domain: 'edge', kind: 'float', data: Float32Array.from({ length: ctx.n }, (_, i) => (!sel || sel[i] ? Math.max(0, Math.min(1, at(a, i))) : was?.[i] ?? 0)) })
})
step('relax', 'Even out', 'Smooths bumps by drawing points toward their neighbours.', [cnt('steps', 'Steps', 4, 0, 200), num('strength', 'Strength', 0.5, { min: 0, max: 1 })], (c, m, own) => { const k = c.on('strength', ctxOf(own, 'mesh', 'point')); return relaxed(m, c.int('steps'), (v) => at(k, v)) })
step('remesh', 'New skin', 'Rebuilds the mesh as one even skin: joins what overlaps, ready to smooth or push out.', [single(num('size', 'Face size', 8, { ...px, min: 0.1 }))], (c, m) => remeshed(m, c.one('size')))
step('decimate', 'Fewer faces', 'Leaves out faces the shape hardly needs.', [single(num('share', 'Keep', 0.5, { min: 0, max: 1 }))], (c, m) => decimated(m, c.one('share')))
step('box_uv', 'Lay texture on', 'Lays the texture straight onto each side at the same size everywhere.', [single(num('size', 'Texture size', 100, { ...px, min: 0.1 }))], (c, m) => withFlatUv(m, 1 / c.one('size')), [], X)

define({
  type: 'solidify', label: 'Thickness', group: E, marks: true, note: 'Gives a sheet or shell thickness.', params: [tick('rim', 'Close the rim', true)], inputs: [geo('geometry', 'Mesh'), num('thickness', 'Thickness', 10, px), single(num('offset', 'Put it', -1, { min: -1, max: 1 }))], outputs: [geo('geometry', 'Mesh'), yes('side', 'Rim'), yes('inside', 'Inner side')],
  run: (c) => ({
    geometry: overMeshes(c.geo(), (m, own) => {
      if (!m.counts.length) return m
      const t = c.on('thickness', ctxOf(own, 'mesh', 'point')), r = solidify(m, (v) => at(t, v), c.one('offset'), c.p<boolean>('rim'))
      let o = r.mesh
      if (c.wants('side')) o = faceFlags(o, c.mark('side'), r.rim)
      if (c.wants('inside')) o = faceFlags(o, c.mark('inside'), r.inside)
      return o
    }), side: { attr: c.mark('side') }, inside: { attr: c.mark('inside') }
  })
})
define({
  type: 'mesh_boolean', label: 'Cut or join solids', group: E, marks: true, note: 'Cuts shapes out of a solid, joins solids into one skin, or keeps what they share. Copies count as real shapes.', params: [choose('op', 'Do', 'difference', [['difference', 'Cut out'], ['union', 'Join'], ['intersect', 'Keep what they share']])],
  inputs: [geo('geometry', 'Solid'), geo('with', 'With', { multi: true })], outputs: [geo('geometry', 'Mesh'), yes('cut', 'Faces from the others')],
  run: (c) => {
    if (!c.env.solids) throw new Error('The solid tools are still loading.')
    const a = realize(c.geo()), others = c.geos('with').map((g) => realize(g).mesh).filter((m): m is GeoMesh => !!m?.counts.length)
    if (!a.mesh?.counts.length) return { geometry: c.p('op') === 'union' ? joinSets(others.map((m) => ({ mesh: m }))) : a }
    if (!others.length) return { geometry: a }
    const r = booleanMesh(c.env.solids, c.p('op') as SolidOp, [a.mesh, ...others])
    return { geometry: tidy({ ...a, mesh: c.wants('cut') ? faceFlags(r.mesh, c.mark('cut'), r.from.map((x) => +(x > 0))) : r.mesh }), cut: { attr: c.mark('cut') } }
  }
})

const AXES: [string, string][] = [['x', 'X, left to right'], ['y', 'Y, up'], ['z', 'Z, toward you']]
define({
  type: 'mirror', label: 'Mirror', group: E, note: 'Adds a mirror image, welded where the two halves meet.', params: [choose('axis', 'Across', 'x', AXES)], inputs: [geo(), single(vec('center', 'Mirror at', [0, 0, 0], px)), single(num('weld', 'Weld closer than', 0.1, { ...px, min: 0 }))], outputs: [geo()],
  run: (c) => {
    const s = c.geo(), o = new Vector3(...c.three('center')), k = c.p('axis'), m = new Matrix4().makeTranslation(o).scale(new Vector3(k === 'x' ? -1 : 1, k === 'y' ? -1 : 1, k === 'z' ? -1 : 1)).multiply(new Matrix4().makeTranslation(o.clone().negate()))
    const all = joinSets([s, transformSet(s, m)])
    return { geometry: all.mesh ? { ...all, mesh: weld(all.mesh, c.one('weld')) } : all }
  }
})
define({
  type: 'array', label: 'Array', group: 'Copies', marks: true, note: 'Copies in a row, round a circle, or along a curve.', params: [choose('mode', 'Copies', 'line', [['line', 'In a row'], ['circle', 'Round a circle'], ['curve', 'Along a curve']]), choose('axis', 'Round', 'y', AXES, (v) => v.mode === 'circle'), tick('turn', 'Turn with it', true, (v) => v.mode !== 'line')],
  inputs: [geo(), geo('curve', 'Curve', { when: (v) => v.mode === 'curve' }), single(int('count', 'How many', 5, { min: 0, max: 100000 })), single(vec('offset', 'Each by', [120, 0, 0], { ...px, when: (v) => v.mode === 'line' })), single(num('radius', 'Radius', 200, { ...px, when: (v) => v.mode === 'circle' })), single(num('sweep', 'Through', 360, { unit: '°', when: (v) => v.mode === 'circle' }))],
  outputs: [geo('geometry', 'Copies'), int('index', 'Number')],
  run: (c) => {
    const n = Math.max(0, c.int('count')), mode = c.p('mode'), turn = c.p<boolean>('turn'), m = new Matrix4(), mats: number[][] = []
    if (mode === 'line') { const o = c.three('offset'); for (let i = 0; i < n; i++) mats.push(m.makeTranslation(o[0] * i, o[1] * i, o[2] * i).toArray()) }
    else if (mode === 'circle') {
      const k = c.p('axis'), ax = new Vector3(+(k === 'x'), +(k === 'y'), +(k === 'z')), out = k === 'x' ? new Vector3(0, 0, 1) : new Vector3(1, 0, 0), r = c.one('radius'), sw = c.one('sweep'), full = Math.abs(sw) >= 359.999, by = ((sw * Math.PI) / 180) / (full || n < 2 ? Math.max(1, n) : n - 1)
      for (let i = 0; i < n; i++) { m.makeRotationAxis(ax, by * i); const p = out.clone().multiplyScalar(r).applyMatrix4(m); mats.push((turn ? m.clone() : new Matrix4()).setPosition(p).toArray()) }
    } else {
      const cv = c.geo('curve').curves
      if (!cv) throw new Error('Plug a curve in for the copies to follow.')
      const line = resample(lineOf(cv), 'count', () => n), q = frameTurns(line)
      for (let i = 0; i < line.pos.length / 3; i++) { if (turn) m.makeRotationFromQuaternion(new Quaternion().fromArray(q, i * 4)); else m.identity(); mats.push(m.clone().setPosition(line.pos[i * 3], line.pos[i * 3 + 1], line.pos[i * 3 + 2]).toArray()) }
    }
    const g = c.geo()
    if (!mats.length || !tidy(g) || !Object.keys(tidy(g)).length) return {}
    return { geometry: { instances: { refs: [g], ref: new Uint32Array(mats.length), mat: Float32Array.from(mats.flat()), attrs: new Map([[c.mark('index'), { domain: 'instance', kind: 'int', data: Float32Array.from(count(mats.length)) }]]) } }, index: { attr: c.mark('index') } }
  }
})
define({
  type: 'deform', label: 'Bend, twist, taper', group: E, note: 'Bends, twists, narrows or stretches geometry along an axis.', params: [choose('mode', 'Do', 'twist', [['twist', 'Twist'], ['bend', 'Bend'], ['taper', 'Taper'], ['stretch', 'Stretch']]), choose('axis', 'Along', 'y', AXES)],
  inputs: [geo(), single(num('angle', 'Angle', 90, { unit: '°', when: (v) => v.mode === 'twist' || v.mode === 'bend' })), single(num('amount', 'Amount', 0.5, { when: (v) => v.mode === 'taper' || v.mode === 'stretch' }))], outputs: [geo()],
  run: (c) => {
    // Along its own length: a runs along the axis, b is the side it bends to, d the other one.
    const s = realize(c.geo()), mode = c.p('mode'), a = c.p('axis') === 'x' ? 0 : c.p('axis') === 'y' ? 1 : 2, b = a === 0 ? 1 : 0, d = 3 - a - b, out: GeoSet = { ...s }
    let lo = Infinity, hi = -Infinity
    for (const k of compsWith(s, 'point')) { const P = s[k as 'mesh']!.pos; for (let i = a; i < P.length; i += 3) { lo = Math.min(lo, P[i]); hi = Math.max(hi, P[i]) } }
    const L = hi - lo, ang = mode === 'twist' || mode === 'bend' ? (c.one('angle') * Math.PI) / 180 : 0, amt = ang ? 0 : mode === 'taper' || mode === 'stretch' ? c.one('amount') : 0
    if (!(L > 0) || (!ang && !amt)) return { geometry: s }
    for (const k of compsWith(s, 'point')) {
      const P = s[k as 'mesh']!.pos, Q = P.slice()
      for (let i = 0; i < P.length; i += 3) {
        const t = (P[i + a] - lo) / L, x = P[i + b], y = P[i + d]
        if (mode === 'twist') { const g = ang * (t - 0.5), z = a === 1 ? -g : g; Q[i + b] = x * Math.cos(z) - y * Math.sin(z); Q[i + d] = x * Math.sin(z) + y * Math.cos(z) }
        else if (mode === 'bend') { const R = L / ang, g = (t - 0.5) * ang; Q[i + a] = (lo + hi) / 2 + (R - x) * Math.sin(g); Q[i + b] = R - (R - x) * Math.cos(g) }
        else { const f = mode === 'taper' ? 1 - amt * t : 1 - amt * 4 * t * (1 - t) * 0.5; Q[i + b] = x * f; Q[i + d] = y * f; if (mode === 'stretch') Q[i + a] = (lo + hi) / 2 + (P[i + a] - (lo + hi) / 2) * (1 + amt) }
      }
      out[k] = (k === 'mesh' ? movedMesh(s.mesh!, Q) : { ...s[k]!, pos: Q }) as never
    }
    return { geometry: out }
  }
})
define({
  type: 'blobs', label: 'Blobs', group: E, note: 'One smooth skin round points that melt into each other: drops, slime, clouds.', params: [], inputs: [geo('geometry', 'Points'), num('radius', 'Radius', 30, { ...px, min: 0 }), single(num('melt', 'Melt together', 20, { ...px, min: 0 })), single(num('detail', 'Face size', 6, { ...px, min: 0.2 }))], outputs: [geo('geometry', 'Mesh')],
  run: (c) => {
    const s = c.geo(), k = compsWith(s, 'point')[0]
    if (!k) return {}
    const r = c.on('radius', ctxOf(s, k, 'point'))
    return { geometry: tidy({ mesh: blobMesh(s[k as 'mesh']!.pos, (i) => at(r, i), c.one('melt'), c.one('detail')) }) }
  }
})

// ── Materials ──

const own = (v: Record<string, unknown>): boolean => v.look === 'colour'
define({
  type: 'set_material', label: 'Material', group: X, note: 'Gives the picked faces a material: a colour and finish of its own, one from the library, or the look of another object.',
  params: [
    choose('look', 'Look', 'colour', [['colour', 'Colour and finish'], ['library', 'From the library'], ['object', 'Like an object'], ['own', 'This object\'s own']]),
    choose('finish', 'Finish', 'soft-plastic', [['matte', 'Matte'], ['gloss', 'Gloss'], ['soft-plastic', 'Soft plastic'], ['clay', 'Clay'], ['rubber', 'Rubber'], ['velvet', 'Velvet'], ['pearl', 'Pearl'], ['glass', 'Glass'], ['dull-metal', 'Dull metal'], ['satin-metal', 'Satin metal'], ['polished-metal', 'Polished metal'], ['chrome', 'Chrome'], ['glow', 'Glow']], own),
    words('preset', 'Name', 'Brushed steel', (v) => v.look === 'library')
  ],
  inputs: [
    geo(), picks(), col('color', 'Colour', '#c9a26b', { when: own }), obj('object', 'Object', { when: (v) => v.look === 'object' }),
    single(num('roughness', 'Roughness', -1, { min: -1, max: 1, when: own })), single(num('metalness', 'Metal', -1, { min: -1, max: 1, when: own }))
  ],
  outputs: [geo()],
  run: (c) => {
    const look = c.p('look'), color = look === 'colour' ? c.num('color') : null, hex = color?.c ? `#${[...color.c].map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0')).join('')}` : '#ffffff'
    const set = (k: string): number | undefined => (c.one(k) >= 0 ? Math.round(c.one(k) * 1000) / 1000 : undefined)
    const id = look === 'own' ? 0 : lookId(look === 'library' ? { preset: c.p('preset').trim() } : look === 'object' ? { object: c.str('object') } : { color: hex, finish: c.p('finish'), roughness: set('roughness'), metalness: set('metalness') })
    const geometry = overMeshes(c.geo(), (m, me) => {
      const ctx = ctxOf(me, 'mesh', 'face'), sel = c.picked('selection', ctx), was = m.attrs.get('material')?.data
      let o = withAttr(m, 'material', { domain: 'face', kind: 'int', data: Float32Array.from({ length: ctx.n }, (_, f) => (!sel || sel[f] ? id : was?.[f] ?? 0)) })
      // A colour that differs from place to place is painted on, over white.
      if (color && !color.c) {
        const cc = ctxOf(me, 'mesh', 'corner'), v = run(color, cc), old = attrField(cc, 'color', 'color'), on = sel && faceOfCorner(m), d = new Float32Array(cc.n * 3)
        for (let i = 0; i < cc.n; i++) for (let k = 0; k < 3; k++) d[i * 3 + k] = !on || sel![on[i]] ? at(v, i, k) : old?.[i * 3 + k] ?? 1
        o = withAttr(o, 'color', { domain: 'corner', kind: 'color', data: d })
      }
      return o
    })
    return { geometry }
  }
})
define({
  type: 'set_color', label: 'Tint', group: X, note: 'Tints faces, points or whole copies; the tint multiplies the material\'s colour.', params: [onDomain('instance', ['instance', 'face', 'point'])], inputs: [geo(), picks(), col('color', 'Colour')], outputs: [geo()],
  run: (c) => {
    let s = c.geo()
    const d = c.p<Domain>('domain')
    for (const k of compsWith(s, d)) {
      const ctx = ctxOf(s, k, d), sel = c.picked('selection', ctx), v = c.all('color', ctx).slice(), was = sel && attrField(ctx, 'color', 'color')
      if (sel) for (let i = 0; i < ctx.n; i++) if (!sel[i]) for (let j = 0; j < 3; j++) v[i * 3 + j] = was?.[i * 3 + j] ?? 1
      s = setAttr(s, k, 'color', { domain: d, kind: 'color', data: v })
    }
    return { geometry: s }
  }
})
define({
  type: 'material_picked', label: 'Has material', group: X, note: 'Picks the faces that have a material of their own (or the object\'s).', params: [choose('which', 'Pick', 'set', [['set', 'Faces given one'], ['own', 'Faces with the object\'s']])], inputs: [], outputs: [yes('selection', 'Selection')],
  run: (c) => { const w = c.p('which') === 'set'; return { selection: { f: (ctx) => { const d = attrField(ctx, 'material', 'float') ?? new Float32Array(ctx.n); return d.map((x) => +((x > 0) === w)) } } } }
})
define({
  type: 'set_uv', label: 'Texture position', group: X, note: 'Puts the texture where a vector says: x across, y up, 0 to 1.', params: [], inputs: [geo(), picks(), vec('uv', 'Position on the texture')], outputs: [geo()],
  run: (c) => ({ geometry: overMeshes(c.geo(), (m, me) => {
    const ctx = ctxOf(me, 'mesh', 'corner'), sel = c.picked('selection', ctx), v = c.all('uv', ctx).slice(), was = m.attrs.get('uv')?.data
    if (sel) for (let i = 0; i < ctx.n; i++) if (!sel[i]) for (let k = 0; k < 3; k++) v[i * 3 + k] = was?.[i * 3 + k] ?? 0
    return withAttr(m, 'uv', { domain: 'corner', kind: 'vector', data: v })
  }) })
})
