import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Vector3 } from 'three'
import { loftSkin } from '../../src/renderer/src/three/loft'
import { cutPanel, PART, pickFaces, type PanelCut } from '../../src/renderer/src/three/panel-cut'
import { checkSurface } from '../../src/renderer/src/three/surface-check'
import { boxCage, creaseMap, faceNormals, faceStarts, polyBounds, polyEdges, polyVolume, quadSphere, vertexCount, type PolyMesh } from '../../src/renderer/src/three/poly'
import type { LoftData } from '../../src/renderer/src/three/types'

const near = (a: number, b: number, tol: number, what: string): void => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`)
const open = (m: PolyMesh): number => {
  const e = polyEdges(m)
  let n = 0
  for (let i = 0; i < e.count; i++) if (e.f1[i] === -1) n++
  return n
}
const pts = (m: PolyMesh): Vector3[] => Array.from({ length: vertexCount(m) }, (_, v) => new Vector3(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2]))
/** A rectangle with rounded corners around (0, 0), z toward the viewer. */
const outline = (w: number, h: number, r: number, z = 0): Vector3[] => {
  const out: Vector3[] = []
  for (const [cx, cy, a0] of [[w / 2 - r, h / 2 - r, 0], [-w / 2 + r, h / 2 - r, 90], [-w / 2 + r, -h / 2 + r, 180], [w / 2 - r, -h / 2 + r, 270]]) {
    for (let k = 0; k <= 8; k++) {
      const a = ((a0 + (k / 8) * 90) * Math.PI) / 180
      out.push(new Vector3(cx + r * Math.cos(a), cy + r * Math.sin(a), z))
    }
  }
  return out
}
const spec = (over: Partial<PanelCut> = {}): PanelCut => ({ outline: outline(120, 80, 14), dir: new Vector3(0, 0, 1), gap: 4, edge: 1, thickness: 4, lip: 10, cell: 6, ...over })

/** The gap at each point of the panel's edge: how far the body's opening is, over their walls. */
function gaps(r: ReturnType<typeof cutPanel>): number[] {
  const body = pts(r.body), e = polyEdges(r.body)
  return r.rim.map((p) => {
    let best = Infinity
    const ab = new Vector3(), ap = new Vector3()
    for (let i = 0; i < e.count; i++) {
      const a = body[e.a[i]]
      if (a.distanceTo(p) > 40) continue
      ab.copy(body[e.b[i]]).sub(a)
      ap.copy(p).sub(a)
      const t = Math.max(0, Math.min(1, ap.dot(ab) / Math.max(1e-12, ab.lengthSq())))
      best = Math.min(best, ap.addScaledVector(ab, -t).length())
    }
    return best
  })
}

test('a panel out of a single big face: solid, the right size, with an even gap', () => {
  const r = cutPanel(boxCage(300, 200, 60), spec())
  assert.equal(open(r.panel), 0, 'the panel is closed')
  const b = polyBounds(r.panel)
  near(b.max.x - b.min.x, 116, 0.05, 'width: the outline less half a gap a side')
  near(b.max.y - b.min.y, 76, 0.05, 'height')
  near(b.max.z, 30, 1e-3, 'flush')
  near(b.max.z - b.min.z, 4, 1e-3, 'thickness')
  const area = 116 * 76 - (4 - Math.PI) * 12 * 12
  near(polyVolume(r.panel), area * 4, area * 4 * 0.01, 'volume')
  const g = gaps(r)
  assert.ok(g.length > 40)
  near(Math.min(...g), 4, 0.1, 'narrowest')
  near(Math.max(...g), 4, 0.15, 'widest')
  // The body: closed but for the inner end of the opening's lip, the far side untouched.
  const lip = pts(r.body).filter((p) => p.z > -29 && p.z < 29)
  assert.ok(lip.length && lip.every((p) => Math.abs(p.z - 20) < 1e-3), 'turned in 10 px')
  assert.equal(r.parts.length, r.panel.counts.length)
  assert.ok([PART.outer, PART.rim, PART.inner].every((p) => r.parts.includes(p)))
  assert.ok(polyVolume(r.panel) > 0, 'faces out')
})

test('the gap stays even where the surface slopes away', () => {
  // A ball seen from the front: at the panel's corners it slopes about 45°.
  const r = cutPanel(quadSphere(240, 240, 240, 40), spec({ outline: outline(150, 110, 20), gap: 5 }))
  assert.equal(open(r.panel), 0)
  const g = gaps(r)
  assert.ok(Math.min(...g) > 4.6 && Math.max(...g) < 5.4, `5 px everywhere: ${Math.min(...g).toFixed(2)} to ${Math.max(...g).toFixed(2)}`)
  // Its outside is still the ball's, in place and in shading.
  const skin = pickFaces(r.panel, (f) => r.parts[f] === PART.outer)
  const p = pts(skin), starts = faceStarts(skin)
  let off = 0, bent = 0
  for (let f = 0; f < skin.counts.length; f++) for (let c = starts[f]; c < starts[f + 1]; c++) {
    const q = p[skin.verts[c]]
    off = Math.max(off, Math.abs(q.length() - 120))
    bent = Math.max(bent, (new Vector3(skin.nrm![c * 3], skin.nrm![c * 3 + 1], skin.nrm![c * 3 + 2]).angleTo(q) * 180) / Math.PI)
  }
  assert.ok(off < 0.05, `on the ball: ${off}`)
  assert.ok(bent < 0.6, `shaded like the ball: ${bent}°`)
})

test('only the near side is cut, from the side asked for', () => {
  const r = cutPanel(boxCage(300, 200, 60), spec({ dir: new Vector3(0, 0, -1), bay: 12 }))
  near(polyBounds(r.panel).min.z, -30, 1e-3, 'the back face')
  const bay = r.bay!
  assert.equal(open(bay), 0, 'the bay is solid')
  assert.ok(polyVolume(bay) > 0, 'and its sides face the right way')
  const floor = faceNormals(bay, faceStarts(bay)).filter((_, i) => i % 3 === 2)
  assert.ok(Math.min(...floor) < -1000, 'its floor faces the opening')
  const b = polyBounds(bay)
  near(b.min.z, -20, 1e-3, 'starts where the lip ends')
  near(b.max.z, -4, 1e-3, 'and goes 12 px in, with a 4 px floor')
  assert.throws(() => cutPanel(boxCage(300, 200, 60), spec({ outline: outline(120, 80, 14).map((p) => p.add(new Vector3(500, 0, 0))) })), /doesn't lie over/)
  assert.throws(() => cutPanel(boxCage(300, 200, 60), spec({ outline: outline(7, 7, 1) })), /too small/)
})

const side = (sharp: boolean): LoftData => ({
  curves: [-200, -70, 70, 200].map((x) => ({ points: [{ x, y: 80, z: 40 }, { x, y: 20, z: 62 }, { x, y: -20, z: 58, sharp }, { x, y: -90, z: 10 }] })), detail: 9
})

test('a sharp line runs on through the panel, and an outline over the edge leaves that edge plain', () => {
  const skin = loftSkin(side(true)).mesh
  const r = cutPanel(skin, spec({ outline: outline(140, 120, 16), body: 3 }))
  assert.equal(open(r.panel), 0)
  assert.equal(open(r.body), 0, 'a sheet body gets its own inner side')
  assert.ok(creaseMap(r.body).size > 10, 'the crease is still on the body')
  // A second panel out of the same sheet, and the skin beside the cuts has no flats or bumps.
  const two = cutPanel(skin, spec({ outline: outline(60, 60, 10).map((p) => p.add(new Vector3(130, 0, 0))), body: 3 }), r.shell)
  assert.equal(open(two.panel), 0)
  assert.equal(open(two.body), 0)
  assert.ok(polyVolume(two.body) < polyVolume(r.body) - 60 * 60 * 2.5, 'both openings are there')
  const smooth = checkSurface(cutPanel(loftSkin(side(false)).mesh, spec({ outline: outline(140, 120, 16), body: 3 })).body)
  assert.equal(smooth.count, 0, `no bumps along the cut: ${smooth.worst}°`)
  // Outline hanging over the bottom of the sheet.
  const low = cutPanel(skin, spec({ outline: outline(140, 120, 16).map((p) => p.add(new Vector3(0, -60, 0))) }))
  assert.equal(open(low.panel), 0)
  near(polyBounds(low.panel).min.y, polyBounds(skin).min.y, 0.6, 'down to the body\'s own edge')
})

test('the reflection check passes a smooth surface and finds a dent', () => {
  const skin = loftSkin(side(false)).mesh
  const good = checkSurface(skin)
  assert.ok(good.measured > 800, `measured ${good.measured}`)
  assert.equal(good.count, 0, `no bumps, worst ${good.worst}°`)
  const bent = checkSurface(loftSkin(side(true)).mesh)
  assert.equal(bent.count, 0, `a sharp line is no bump: ${bent.worst}°`)
  // Push one point in by a fifth of a pixel.
  let hit = 0, best = Infinity
  for (let v = 0; v < vertexCount(skin); v++) {
    const d = Math.hypot(skin.pos[v * 3] - 30, skin.pos[v * 3 + 1] - 0)
    if (d < best) {
      best = d
      hit = v
    }
  }
  const where = new Vector3(skin.pos[hit * 3], skin.pos[hit * 3 + 1], skin.pos[hit * 3 + 2])
  skin.pos[hit * 3 + 2] -= 0.2
  const bad = checkSurface(skin)
  assert.equal(bad.count, 1)
  assert.ok(bad.bumps[0].at.distanceTo(where) < 15, 'where it is')
  assert.ok(bad.bumps[0].angle > 0.5 && bad.bumps[0].height > 0.03, `${bad.bumps[0].angle}°, ${bad.bumps[0].height} px`)
  // A rounded feature line is the design; a dent on it is not.
  const lined = loftSkin({ ...side(false), curves: side(false).curves.map((c) => ({ points: c.points.map((p, i) => (i === 2 ? { ...p, sharp: true, round: 10 } : p)) })), detail: 5 }).mesh
  const line = checkSurface(lined)
  assert.equal(line.count, 0, `a rounded line: ${line.worst}°`)
  let peak = 0
  for (let v = 0; v < vertexCount(lined); v++) if (Math.hypot(lined.pos[v * 3], lined.pos[v * 3 + 1] - 20) < Math.hypot(lined.pos[peak * 3], lined.pos[peak * 3 + 1] - 20)) peak = v
  lined.pos[peak * 3 + 2] -= 0.4
  assert.equal(checkSurface(lined).count, 1, 'a dent on the line')
  near(checkSurface(quadSphere(200, 200, 200, 24)).curvature.reduce((a, b) => Math.max(a, b), 0), 0.01, 0.002, 'curvature of a ball')
})
