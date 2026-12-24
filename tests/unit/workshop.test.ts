import assert from 'node:assert/strict'
import test from 'node:test'
import Module from 'manifold-3d'
import { makeKit, setSolids, type Built, type Part } from '../../src/renderer/src/three/workshop/kit'

const lib = await Module()
lib.setup()
setSolids(lib)

type Kit = Record<string, (...a: any[]) => any> // eslint-disable-line @typescript-eslint/no-explicit-any
const build = (fn: (k: Kit) => void, job = {}): Built => { const { kit, finish } = makeKit(job); fn(kit as Kit); return finish() }
const k = makeKit().kit as Kit

/** Edges used other than once each way, and the volume. */
function check(p: Part): { open: number; volume: number } {
  const g = p.baked(), seen = new Map<string, number>()
  let v = 0
  for (let t = 0; t < g.tri.length; t += 3) {
    const i = [g.tri[t], g.tri[t + 1], g.tri[t + 2]]
    for (let e = 0; e < 3; e++) { const key = `${i[e]},${i[(e + 1) % 3]}`; seen.set(key, (seen.get(key) ?? 0) + 1) }
    const [a, b, c] = i.map((n) => [g.pos[n * 3], g.pos[n * 3 + 1], g.pos[n * 3 + 2]])
    v += (a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6
  }
  let open = 0
  for (const [key, n] of seen) { const [a, b] = key.split(','); if (n !== 1 || seen.get(`${b},${a}`) !== 1) open++ }
  return { open, volume: v }
}

test('every solid is closed, right side out and the right size', () => {
  const near = (p: Part, want: number, off = 0.03): void => {
    const r = check(p)
    assert.equal(r.open, 0, 'open edges')
    assert.ok(Math.abs(r.volume - want) < want * off, `volume ${r.volume}, wanted ${want}`)
  }
  near(k.box(10, 20, 5), 1000, 1e-4)
  near(k.box(10, 20, 5, { bevel: 0.5, round: 2 }), 1000, 0.05)
  near(k.plate(k.circle(10), { thick: 2, holes: [k.circle(5)], bevel: 0.2 }), Math.PI * 75 * 2)
  near(k.rod(3, 10, { bevel: 0.3 }), Math.PI * 90)
  near(k.tube(5, 3, 10, { bevel: 0.2 }), Math.PI * 160)
  near(k.ball(5), (4 / 3) * Math.PI * 125)
  near(k.turn([[0, 0], [4, 0], [4, 6], [0, 6]], { from: 0, to: 90 }), (Math.PI * 16 * 6) / 4)
  near(k.sweep([[0, 0, 0], [10, 0, 0]], 2), Math.PI * 40, 0.04)
  near(k.sweep(Array.from({ length: 24 }, (_, i) => k.polar(10, i * 15)), 1, { closed: true }), Math.PI * Math.PI * 20, 0.04)
  near(k.sheet((u: number, v: number) => [u * 10, v * 10, 0], { thick: 1 }), 100, 1e-4)
  near(k.sheet((u: number, v: number) => [10 * Math.cos(u * 2 * Math.PI), 10 * Math.sin(u * 2 * Math.PI), v * 5], { thick: 1, loopU: true, nu: 96 }), Math.PI * 19 * 5, 0.02)
})

test('hardware is closed', () => {
  for (const head of ['cap', 'button', 'hex', 'flat', 'flange']) for (const drive of ['hex', 'torx', 'slot', 'none']) {
    const r = check(k.bolt({ d: 6, length: 12, head, drive }))
    assert.equal(r.open, 0, `${head} ${drive}`)
    assert.ok(r.volume > 0)
  }
  for (const [n, p] of Object.entries({ nut: k.nut(), washer: k.washer(), rivet: k.rivet(), knurl: k.knurl(8, 10), ridges: k.knurl(8, 10, { straight: true }), thread: k.thread(4, 10), spring: k.spring(5, 0.6, 12), gear: k.gear(20, { hole: 4 }) })) assert.equal(check(p).open, 0, n)
})

test('cutting, joining and moving', () => {
  const a = k.box(10, 10, 10)
  const h = check(a.cut(k.rod(2, 20)))
  assert.ok(Math.abs(h.volume - (1000 - Math.PI * 40)) < 3)
  assert.ok(Math.abs(check(a.join(a.move(5))).volume - 1500) < 1)
  assert.ok(Math.abs(check(a.mirror('x').move(3)).volume - 1000) < 1)
  const b = k.box(2, 4, 6).rotate(0, 90, 0).bounds()
  assert.ok(Math.abs(b.max[0] - 3) < 1e-4 && Math.abs(b.max[2] - 1) < 1e-4)
  const up = k.rod(1, 10).move(0, 0, 5).aim([0, 1, 0]).bounds()
  assert.ok(Math.abs(up.max[1] - 10) < 1e-4)
  assert.throws(() => k.sheet((u: number, v: number) => [u, v, 0]).cut(a), /closed solids/)
})

test('copies share one mesh, and many copies become one object', () => {
  const r = build(({ add, ring, bolt, box }) => { add(box(100, 100, 4), 'Base', 'iron'); add(ring(bolt(), 12, { r: 30 }), 'Bolts', 'steel'); add(ring(bolt(), 40, { r: 40 }), 'Studs') })
  assert.equal(r.objects.filter((o) => o.group === 'Bolts').length, 12)
  assert.equal(new Set(r.objects.filter((o) => o.group === 'Bolts').map((o) => o.mesh)).size, 1)
  assert.equal(r.objects.filter((o) => o.name === 'Studs').length, 1)
  assert.deepEqual(r.loose, [])
})

test('sizes and the seed change what is built; loose parts are named', () => {
  const script = ({ add, box, size, rand }: Kit): void => { add(box(size('width', 10, { min: 5, max: 20 }), 5, 5), 'Body'); add(box(1, 1, 1).move(rand(100, 200)), 'Lost') }
  const a = build(script), b = build(script, { sizes: { width: 90 }, seed: 2 })
  assert.deepEqual(a.sizes, [{ name: 'width', min: 5, max: 20, step: 1, value: 10 }])
  assert.equal(b.sizes[0].value, 20)
  assert.equal(b.objects[0].size[0], 20)
  assert.notEqual(a.objects[1].position[0], b.objects[1].position[0])
  assert.equal(build(script).objects[1].position[0], a.objects[1].position[0])
  assert.equal(a.loose.length, 1)
  assert.throws(() => build(() => undefined), /added nothing/)
})

test('letters: holes, circle and engraving', () => {
  const sq = (a: number, b: number, back = false): (string | number)[][] => { const p = [[a, -a], [b, -a], [b, -b], [a, -b]]; if (back) p.reverse(); return p.map((q, i) => [i ? 'L' : 'M', ...q]) }
  const font = { cap: 70, kern: {}, glyphs: { O: { advance: 80, path: [...sq(0, 70), ...sq(20, 50, true)] }, ' ': { advance: 30, path: [] } } }
  const { kit } = makeKit({ fonts: { default: font } })
  const t = (kit as Kit).text('O O', { size: 7, depth: 1 })
  assert.equal(check(t).open, 0)
  assert.ok(Math.abs(check(t).volume - 2 * (49 - 9)) < 0.1)
  const round = (kit as Kit).text('O', { size: 7, depth: 1, circle: { r: 50, at: 0 } }).bounds()
  assert.ok(round.min[0] > 45 && round.max[0] < 55)
  assert.ok(check(k.box(30, 20, 4).cut(t.move(0, 0, 1.5))).volume < 2400)
  assert.throws(() => (kit as Kit).text('x'), /no "x"/)
})

test('fine gives a part points to bend with and keeps it shut', () => {
  const flat = k.box(40, 10, 2, { bevel: 0.4 }) as Part, more = flat.fine(1.5)
  const edges = new Map<string, number>()
  let longest = 0
  const { pos, tri } = more.geo
  for (let t = 0; t < tri.length; t += 3) for (let c = 0; c < 3; c++) {
    const a = tri[t + c], b = tri[t + ((c + 1) % 3)]
    edges.set(`${a}|${b}`, (edges.get(`${a}|${b}`) ?? 0) + 1)
    longest = Math.max(longest, Math.hypot(pos[a * 3] - pos[b * 3], pos[a * 3 + 1] - pos[b * 3 + 1], pos[a * 3 + 2] - pos[b * 3 + 2]))
  }
  assert.ok(longest <= 1.5 + 1e-6, `${longest}`)
  assert.ok([...edges].every(([key, n]) => n === edges.get(key.split('|').reverse().join('|'))), 'open edges')
  assert.deepEqual(more.bounds(), flat.bounds())
  // Bent, it follows the curve instead of cutting the corner.
  const bent = more.map((x, y, z) => [x, y, z - x * x * 0.02])
  assert.ok(bent.bounds().min[2] < -8.6)
  assert.throws(() => flat.fine(0), /longest edge/)
})

test('paint colours every point and survives moving, joining and cutting; mesh takes colours too', () => {
  const near = (a: number, b: number): void => assert.ok(Math.abs(a - b) < 0.01, `${a}, wanted ${b}`)
  const b = build((q) => { q.add(q.ball(5).paint((p: number[]) => (p[1] > 0 ? '#ff0000' : [0, 0, 1])).move(20, 3, 0), 'Ball', { color: '#ffffff' }) })
  const m = b.meshes[0]
  assert.equal(m.colors?.length, m.positions.length)
  let red = 0, blue = 0
  for (let i = 0; i < m.positions.length; i += 3) { if (m.colors![i] > 0.99) red++; if (m.colors![i + 2] > 0.99) blue++ }
  assert.ok(red > 20 && blue > 20 && red + blue === m.positions.length / 3, `${red} red, ${blue} blue`)

  // An unpainted part joined to a painted one stays white; the painted one keeps its colour.
  const both = k.box(4, 4, 4).paint(() => '#ff0000').baked(), two = build((q) => { q.add([q.box(4, 4, 4).paint(() => '#ff0000'), q.box(4, 4, 4).move(10, 0, 0)], 'Two') })
  assert.ok(both.col && both.col[0] > 0.99 && both.col[1] < 0.01)
  assert.equal(two.meshes.length > 0, true)

  // The second pass sees the first one's colour, as it looks on screen.
  let seen = 0
  k.box(2, 2, 2).paint(() => [0.5, 0.25, 1]).paint((_p: number[], _n: number[], old: number[]) => { near(old[0], 0.5); near(old[1], 0.25); near(old[2], 1); seen++; return '#fff' }).baked()
  assert.ok(seen > 0)

  const tri = k.mesh([[0, 0, 0], [10, 0, 0], [0, 10, 0]], [[0, 1, 2]], { colors: ['#ff0000', '#00ff00', '#0000ff'] }).baked()
  assert.equal(tri.col!.length, 9); near(tri.col![0], 1); near(tri.col![4], 1); near(tri.col![8], 1)
  assert.throws(() => k.box(1, 1, 1).paint(() => 'red-ish' as never).baked())
})

test('frame gives several scripts one shared box', () => {
  const b = build((q) => { q.frame([-10, -20, -30], [40, 50, 60]); q.add(q.ball(2), 'Ball') })
  assert.deepEqual([b.min, b.max], [[-10, -20, -30], [40, 50, 60]])
  assert.throws(() => build((q) => q.frame([1, 0, 0], [0, 1, 1])), /two corners/)
})
