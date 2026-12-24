// Loose points and copies: spreading points over and inside things, and
// putting something on every one of them.

import { Matrix4, Quaternion, Vector3 } from 'three'
import { bounds, compAttrs, count, guard, joinInstances, pickPoints, realize, tidy, trianglesOf, withAttr, type Attr, type GeoInstances, type GeoPoints, type GeoSet } from './data'
import { attrField, ctxOf, define, FIELDS, type Arg } from './eval'
import { choose, compsWith, geo, int, num, onDomain, picks, rot, single, tick, vec } from './kit'
import { insideOf, valuesAt } from './mesh'
import { hash4, stream } from './noise'
import { lineOf } from './curve'
import type { Domain } from './data'

const P = 'Points', K = 'Copies', px = { unit: 'px' }
const at = (a: Arg, i: number, k = 0): number => a.d[i * a.s + k]
const cloud = (pos: Float32Array, attrs = new Map<string, Attr>()): { geometry: GeoSet } => ({ geometry: tidy({ points: { pos, attrs } }) })

define({
  type: 'points', label: 'Points', group: P, note: 'So many loose points, each at a place that may differ: by number, at random, along a sum.', params: [], inputs: [single(int('count', 'How many', 10, { min: 0 })), vec('position', 'Where', [0, 0, 0], px), num('radius', 'Radius', 1, { min: 0 })], outputs: [geo('geometry', 'Points')],
  run: (c) => {
    const n = guard(c.int('count'), 'points'), blank: GeoSet = { points: { pos: new Float32Array(n * 3), attrs: new Map() } }, ctx = ctxOf(blank, 'points', 'point')
    return cloud(c.all('position', ctx).slice(), new Map([['radius', { domain: 'point', kind: 'float', data: c.all('radius', ctx) }]]))
  }
})
define({
  type: 'point_grid', label: 'Rows of points', group: P, note: 'Points in even rows: across, up and deep. A brick pattern shifts every other row.', params: [tick('brick', 'Shift every other row')], inputs: [single(int('x', 'Across', 10, { min: 1 })), single(int('y', 'Up', 1, { min: 1 })), single(int('z', 'Deep', 10, { min: 1 })), single(vec('spacing', 'Apart', [50, 50, 50], px))], outputs: [geo('geometry', 'Points')],
  run: (c) => {
    const [x, y, z] = ['x', 'y', 'z'].map((k) => Math.max(1, c.int(k))), s = c.three('spacing'), pos = new Float32Array(guard(x * y * z, 'points') * 3), brick = c.p<boolean>('brick')
    let i = 0
    for (let k = 0; k < z; k++) for (let j = 0; j < y; j++) for (let q = 0; q < x; q++) { pos[i++] = (q - (x - 1) / 2 + (brick && (j + k) % 2 ? 0.5 : 0)) * s[0]; pos[i++] = (j - (y - 1) / 2) * s[1]; pos[i++] = (k - (z - 1) / 2) * s[2] }
    return cloud(pos)
  }
})

/** The turn that stands y along a normal. */
const UPRIGHT = new Vector3(0, 1, 0)
define({
  type: 'scatter', label: 'Scatter on faces', group: P, marks: true, note: 'Spreads points over a surface: at random, or evenly so none come closer than a distance. Density thins them out where you say.',
  params: [choose('mode', 'By', 'count', [['count', 'Number'], ['density', 'Density'], ['even', 'Distance between them']])],
  inputs: [
    geo('geometry', 'On'), picks(), single(int('count', 'How many', 200, { min: 0, when: (v) => v.mode === 'count' })), single(num('density', 'Per 100 × 100 px', 4, { min: 0, when: (v) => v.mode === 'density' })),
    single(num('distance', 'Apart by at least', 30, { ...px, min: 0.1, when: (v) => v.mode === 'even' })), num('weight', 'Density', 1, { min: 0, max: 1 }), single(int('seed', 'Seed', 0))
  ],
  outputs: [geo('geometry', 'Points'), vec('normal', 'Way the surface faces'), rot('rotation', 'Turn')],
  run: (c) => {
    const s = realize(c.geo()), m = s.mesh
    if (!m || !m.counts.length) return {}
    const mode = c.p('mode'), rnd = stream(c.int('seed') * 7919 + 17), { corners, face } = trianglesOf(m), fc = ctxOf({ mesh: m }, 'mesh', 'face'), sel = c.picked('selection', fc), nt = face.length, run = new Float64Array(nt), P0 = m.pos
    let total = 0
    const a = new Vector3(), b = new Vector3(), d = new Vector3()
    for (let t = 0; t < nt; t++) {
      if (!sel || sel[face[t]]) {
        const [i, j, k] = [0, 1, 2].map((x) => m.verts[corners[t * 3 + x]] * 3)
        total += a.fromArray(P0, j).sub(d.fromArray(P0, i)).cross(b.fromArray(P0, k).sub(d)).length() / 2
      }
      run[t] = total
    }
    if (!(total > 0)) return {}
    const gap = mode === 'even' ? Math.max(0.1, c.one('distance')) : 0
    // Tightly packed circles take a share of the room; far more tries than fit leave few holes.
    const want = mode === 'count' ? c.int('count') : mode === 'density' ? (total / 1e4) * c.one('density') : (total / (gap * gap * 0.8)) * 6
    if (mode === 'even' && want > 3_000_000) throw new Error('That close together makes too many points: raise the distance.')
    const n = mode === 'even' ? Math.ceil(want) : guard(want, 'points'), tris = new Uint32Array(n), bary = new Float32Array(n * 3), pos = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) {
      const r = rnd() * total
      let lo = 0, hi = nt - 1
      while (lo < hi) { const mid = (lo + hi) >> 1; if (run[mid] <= r) lo = mid + 1; else hi = mid }
      const u = Math.sqrt(rnd()), v = rnd(), w = [1 - u, u * (1 - v), u * v]
      tris[i] = lo
      bary.set(w, i * 3)
      for (let x = 0; x < 3; x++) { const p = m.verts[corners[lo * 3 + x]] * 3; for (let k = 0; k < 3; k++) pos[i * 3 + k] += P0[p + k] * w[x] }
    }
    const val = (data: Float32Array, w: number, on: Attr['domain'], keep: Uint32Array): Float32Array => valuesAt(m, data, w, on, Uint32Array.from(keep, (i) => tris[i]), Float32Array.from([...keep].flatMap((i) => [bary[i * 3], bary[i * 3 + 1], bary[i * 3 + 2]])))
    let keep: Uint32Array = count(n)
    const wt = c.num('weight')
    if (wt.f || wt.c![0] < 1) {
      const den = val(c.all('weight', ctxOf({ mesh: m }, 'mesh', 'corner')), 1, 'corner', keep)
      // Each point keeps its own luck, so thinning takes points away and never moves the rest.
      keep = keep.filter((i) => hash4(i, c.int('seed'), 5, 11) < den[i])
    }
    if (mode === 'even') {
      const cells = new Map<string, number[]>(), q = (x: number): number => Math.floor(x / gap)
      keep = keep.filter((i) => {
        const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2], cx = q(x), cy = q(y), cz = q(z)
        for (let e = -1; e <= 1; e++) for (let f = -1; f <= 1; f++) for (let g = -1; g <= 1; g++) for (const o of cells.get(`${cx + e},${cy + f},${cz + g}`) ?? []) if (Math.hypot(pos[o * 3] - x, pos[o * 3 + 1] - y, pos[o * 3 + 2] - z) < gap) return false
        const k = `${cx},${cy},${cz}`, l = cells.get(k)
        if (l) l.push(i)
        else cells.set(k, [i])
        return true
      })
      guard(keep.length, 'points')
    }
    const p = new Float32Array(keep.length * 3)
    keep.forEach((i, k) => { for (let x = 0; x < 3; x++) p[k * 3 + x] = pos[i * 3 + x] })
    const attrs = new Map<string, Attr>(), w = { float: 1, int: 1, bool: 1, vector: 3, color: 3, rotation: 4 }
    for (const [name, x] of m.attrs) {
      if (['material', 'smooth', 'crease'].includes(name) || x.domain === 'edge') continue
      const v = val(x.data, w[x.kind], x.domain, keep)
      attrs.set(name, { domain: 'point', kind: x.kind, data: x.kind === 'bool' || x.kind === 'int' ? v.map(Math.round) : v })
    }
    const fn = FIELDS.normal.f(fc), nor = new Float32Array(keep.length * 3)
    keep.forEach((i, k) => { for (let x = 0; x < 3; x++) nor[k * 3 + x] = fn[face[tris[i]] * 3 + x] })
    attrs.set('normal', { domain: 'point', kind: 'vector', data: nor })
    attrs.set('id', { domain: 'point', kind: 'int', data: Float32Array.from(keep) })
    if (c.wants('rotation')) {
      const r = new Float32Array(keep.length * 4), qn = new Quaternion()
      for (let i = 0; i < keep.length; i++) qn.setFromUnitVectors(UPRIGHT, a.fromArray(nor, i * 3)).toArray(r, i * 4)
      attrs.set(c.mark('rotation'), { domain: 'point', kind: 'rotation', data: r })
    }
    return { ...cloud(p, attrs), normal: { attr: 'normal' }, rotation: { attr: c.mark('rotation') } }
  }
})
define({
  type: 'scatter_inside', label: 'Scatter inside', group: P, note: 'Points inside a closed mesh: at random, or in even rows.', params: [choose('mode', 'Points', 'random', [['random', 'At random'], ['grid', 'In rows']])],
  inputs: [geo('geometry', 'Inside'), single(int('count', 'How many', 200, { min: 0, when: (v) => v.mode === 'random' })), single(num('spacing', 'Apart', 20, { ...px, min: 0.5, when: (v) => v.mode === 'grid' })), single(int('seed', 'Seed', 0, { when: (v) => v.mode === 'random' }))], outputs: [geo('geometry', 'Points')],
  run: (c) => {
    const m = realize(c.geo()).mesh, b = m && bounds({ mesh: m })
    if (!m || !m.counts.length || !b) return {}
    const out: number[] = [], v = new Vector3(), size = b.max.clone().sub(b.min)
    if (c.p('mode') === 'grid') {
      const s = Math.max(0.5, c.one('spacing')), n = [size.x, size.y, size.z].map((x) => Math.max(1, Math.ceil(x / s - 1e-6)))
      if (n[0] * n[1] * n[2] > 1_000_000) throw new Error('Rows that close together make too many points: raise the distance.')
      const o = [size.x, size.y, size.z].map((x, k) => (x - (n[k] - 1) * s) / 2)
      for (let k = 0; k < n[2]; k++) for (let j = 0; j < n[1]; j++) for (let i = 0; i < n[0]; i++) if (insideOf(m, v.set(b.min.x + o[0] + i * s, b.min.y + o[1] + j * s, b.min.z + o[2] + k * s))) out.push(v.x, v.y, v.z)
    } else {
      const n = guard(c.int('count'), 'points'), r = stream(c.int('seed') * 104729 + 3)
      if (n > 200_000) throw new Error('200,000 points inside a mesh at most.')
      for (let i = 0; out.length < n * 3 && i < n * 400; i++) if (insideOf(m, v.set(b.min.x + r() * size.x, b.min.y + r() * size.y, b.min.z + r() * size.z))) out.push(v.x, v.y, v.z)
      if (out.length < n * 3) c.warn('The mesh is too thin to hold that many.')
    }
    return cloud(Float32Array.from(out))
  }
})
define({
  type: 'mesh_to_points', label: 'To points', group: P, note: 'A loose point at every point, edge, face or curve point.', params: [onDomain('point', ['point', 'edge', 'face'])], inputs: [geo(), picks(), num('radius', 'Radius', 1, { min: 0 })], outputs: [geo('geometry', 'Points')],
  run: (c) => {
    const s = c.geo(), d = c.p<Domain>('domain'), k = compsWith(s, d)[0]
    if (!k) return {}
    const src: GeoSet = k === 'curves' ? { curves: lineOf(s.curves!) } : s, ctx = ctxOf(src, k, d), sel = c.picked('selection', ctx), r = c.on('radius', ctx), p = FIELDS.position.f(ctx), keep = [...count(ctx.n)].filter((i) => !sel || sel[i]), attrs = new Map<string, Attr>()
    const w = { float: 1, int: 1, bool: 1, vector: 3, color: 3, rotation: 4 }, take = (data: Float32Array, z: number): Float32Array => Float32Array.from(keep.flatMap((i) => [...data.subarray(i * z, i * z + z)]))
    for (const [name, a] of compAttrs(src, k)!) { if (['material', 'smooth', 'crease'].includes(name)) continue; const v = attrField(ctx, name, a.kind); if (v) attrs.set(name, { domain: 'point', kind: a.kind, data: take(v, w[a.kind]) }) }
    if (k === 'mesh') attrs.set('normal', { domain: 'point', kind: 'vector', data: take(FIELDS.normal.f(ctx), 3) })
    attrs.set('radius', { domain: 'point', kind: 'float', data: Float32Array.from(keep, (i) => at(r, i)) })
    return cloud(take(p, 3), attrs)
  }
})
define({
  type: 'points_to_mesh', label: 'Points to mesh points', group: P, note: 'Loose points as the points of a mesh with no faces.', params: [], inputs: [geo('geometry', 'Points')], outputs: [geo('geometry', 'Mesh')],
  run: (c) => { const p = c.geo().points; return p ? { geometry: { mesh: { pos: p.pos, counts: new Uint32Array(0), verts: new Uint32Array(0), attrs: p.attrs } } } : {} }
})

// ── Copies ──

define({
  type: 'instance_on_points', label: 'Copy onto points', group: K, note: 'Puts a copy of something on every point, turned and sized as you like. A copy costs almost nothing, however detailed it is: a hundred thousand are fine.',
  params: [tick('pick', 'Choose among several copies')],
  inputs: [geo('points', 'Points'), picks(), geo('instance', 'What to copy'), int('index', 'Which one', undefined, { implicit: 'index', when: (v) => v.pick === true }), rot('rotation', 'Turn'), vec('scale', 'Size', [1, 1, 1])], outputs: [geo('geometry', 'Copies')],
  run: (c) => {
    const s = c.geo('points'), what = c.geo('instance'), pick = c.p<boolean>('pick'), refs: GeoSet[] = [], own: Matrix4[] = []
    if (pick && what.instances) {
      const it = what.instances
      for (let i = 0; i < it.ref.length; i++) { refs.push(it.refs[it.ref[i]]); own.push(new Matrix4().fromArray(it.mat, i * 16)) }
      const rest = tidy({ ...what, instances: undefined })
      if (Object.keys(rest).length) { refs.push(rest); own.push(new Matrix4()) }
    } else if (Object.keys(tidy(what)).length) { refs.push(what); own.push(new Matrix4()) }
    if (!refs.length) { if (c.has('instance')) return {}; throw new Error('Plug in what to copy.') }
    const m = new Matrix4(), p = new Vector3(), q = new Quaternion(), z = new Vector3(), list: GeoInstances[] = [], plain = own.every((x) => x.equals(new Matrix4()))
    for (const comp of compsWith(s, 'point')) {
      const src: GeoSet = comp === 'curves' ? { curves: lineOf(s.curves!) } : s, ctx = ctxOf(src, comp, 'point'), sel = c.picked('selection', ctx), r = c.on('rotation', ctx), k = c.on('scale', ctx), ix = pick ? c.on('index', ctx) : null, pos = FIELDS.position.f(ctx)
      const keep = sel ? count(ctx.n).filter((i) => sel[i] === 1) : count(ctx.n), mat = new Float32Array(guard(keep.length, 'instances') * 16), ref = new Uint32Array(keep.length)
      for (let j = 0; j < keep.length; j++) {
        const i = keep[j]
        m.compose(p.fromArray(pos, i * 3), q.set(at(r, i), at(r, i, 1), at(r, i, 2), at(r, i, 3)), z.set(at(k, i), at(k, i, 1), at(k, i, 2)))
        if (ix) ref[j] = ((Math.round(at(ix, i)) % refs.length) + refs.length) % refs.length
        if (!plain) m.multiply(own[ref[j]])
        m.toArray(mat, j * 16)
      }
      const attrs = new Map<string, Attr>(), w = { float: 1, int: 1, bool: 1, vector: 3, color: 3, rotation: 4 }
      for (const [name, a] of compAttrs(src, comp)!) {
        // The point's own shape stays behind; what it carries goes to its copy.
        if (['radius', 'tilt', 'normal', 'uv', 'material', 'smooth', 'crease', 'in', 'out', 'type', 'resolution', 'upright'].includes(name)) continue
        const v = attrField(ctx, name, a.kind)!, n = w[a.kind], d = new Float32Array(keep.length * n)
        for (let j = 0; j < keep.length; j++) for (let x = 0; x < n; x++) d[j * n + x] = v[keep[j] * n + x]
        attrs.set(name, { domain: 'instance', kind: a.kind, data: d })
      }
      if (keep.length) list.push({ refs, ref, mat, attrs })
    }
    return { geometry: list.length === 1 ? { instances: list[0] } : list.length ? { instances: joinInstances(list) } : {} }
  }
})
define({
  type: 'realize', label: 'Make copies real', group: K, note: 'Turns copies into geometry of their own, to cut, weld or shape further. Needs memory for every one.', params: [], inputs: [geo(), single(int('depth', 'Copies inside copies', 32, { min: 1, max: 32 }))], outputs: [geo()], run: (c) => ({ geometry: realize(c.geo(), c.int('depth')) })
})
const turned = (type: string, label: string, note: string, input: ReturnType<typeof num>, fn: (m: Matrix4, a: Arg, i: number, own: boolean, center: Arg) => void): void => define({
  type, label, group: K, note, params: [choose('space', 'About', 'own', [['own', 'Its own axes'], ['world', 'The object\'s axes']])], inputs: [geo('geometry', 'Copies'), picks(), input, vec('center', 'Around', [0, 0, 0], px)], outputs: [geo('geometry', 'Copies')],
  run: (c) => {
    const s = c.geo(), it = s.instances
    if (!it) return { geometry: s }
    const ctx = ctxOf(s, 'instances', 'instance'), sel = c.picked('selection', ctx), a = c.on(input.name, ctx), o = c.on('center', ctx), mat = it.mat.slice(), m = new Matrix4(), own = c.p('space') === 'own'
    for (let i = 0; i < ctx.n; i++) if (!sel || sel[i]) { m.fromArray(mat, i * 16); fn(m, a, i, own, o); m.toArray(mat, i * 16) }
    return { geometry: { ...s, instances: { ...it, mat } } }
  }
})
const about = (m: Matrix4, by: Matrix4, o: Arg, i: number, own: boolean): void => {
  const t = new Matrix4().makeTranslation(at(o, i), at(o, i, 1), at(o, i, 2)), b = new Matrix4().makeTranslation(-at(o, i), -at(o, i, 1), -at(o, i, 2)), all = t.multiply(by).multiply(b)
  if (own) m.multiply(all)
  // The place stays put; only what is there turns, unless it goes round somewhere else.
  else { const p = new Vector3().setFromMatrixPosition(m), back = new Matrix4().makeTranslation(p); m.setPosition(0, 0, 0).premultiply(all).premultiply(back) }
}
turned('rotate_instances', 'Turn copies', 'Turns each copy, each by its own amount.', rot('rotation', 'Turn'), (m, a, i, own, o) => about(m, new Matrix4().makeRotationFromQuaternion(new Quaternion(at(a, i), at(a, i, 1), at(a, i, 2), at(a, i, 3))), o, i, own))
turned('scale_instances', 'Size of copies', 'Sizes each copy, each by its own amount.', vec('scale', 'Size', [1, 1, 1]), (m, a, i, own, o) => about(m, new Matrix4().makeScale(at(a, i), at(a, i, 1), at(a, i, 2)), o, i, own))
define({
  type: 'translate_instances', label: 'Move copies', group: K, note: 'Moves each copy, each by its own amount.', params: [choose('space', 'Along', 'own', [['own', 'Its own axes'], ['world', 'The object\'s axes']])], inputs: [geo('geometry', 'Copies'), picks(), vec('offset', 'By', [0, 0, 0], px)], outputs: [geo('geometry', 'Copies')],
  run: (c) => {
    const s = c.geo(), it = s.instances
    if (!it) return { geometry: s }
    const ctx = ctxOf(s, 'instances', 'instance'), sel = c.picked('selection', ctx), a = c.on('offset', ctx), mat = it.mat.slice(), own = c.p('space') === 'own', m = new Matrix4(), v = new Vector3()
    for (let i = 0; i < ctx.n; i++) if (!sel || sel[i]) { v.set(at(a, i), at(a, i, 1), at(a, i, 2)); if (own) v.transformDirection(m.fromArray(mat, i * 16)).multiplyScalar(Math.hypot(at(a, i), at(a, i, 1), at(a, i, 2))); for (let k = 0; k < 3; k++) mat[i * 16 + 12 + k] += v.getComponent(k) }
    return { geometry: { ...s, instances: { ...it, mat } } }
  }
})
define({
  type: 'instances_to_points', label: 'Copies to points', group: K, note: 'A loose point where each copy is.', params: [], inputs: [geo('geometry', 'Copies'), picks(), num('radius', 'Radius', 1, { min: 0 })], outputs: [geo('geometry', 'Points')],
  run: (c) => {
    const s = c.geo()
    if (!s.instances) return {}
    const ctx = ctxOf(s, 'instances', 'instance'), sel = c.picked('selection', ctx), r = c.all('radius', ctx), keep = [...count(ctx.n)].filter((i) => !sel || sel[i])
    const all: GeoPoints = { pos: FIELDS.position.f(ctx), attrs: new Map([...s.instances.attrs].map(([n, a]): [string, Attr] => [n, { ...a, domain: 'point' }])) }
    return { geometry: { points: pickPoints(withAttr(all, 'radius', { domain: 'point', kind: 'float', data: r }), keep) } }
  }
})
