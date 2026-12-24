import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fieldAccel, planEmit, simulate, type BodySpec } from '../../src/renderer/src/three/physics-sim'

const table = (y = -200): BodySpec => ({
  id: 'table',
  kind: 'passive',
  colliders: [{ shape: { type: 'box', hx: 600, hy: 20, hz: 400 } }],
  position: [0, y, 0],
  rotation: [0, 0, 0, 1]
})

const coin = (id: string, x: number, y: number, extra: Partial<BodySpec> = {}): BodySpec => ({
  id,
  kind: 'active',
  colliders: [{ shape: { type: 'cylinder', hh: 6, r: 40, round: 2 } }],
  position: [x, y, 0],
  // Tipped 30 degrees about z, so it lands on its rim first.
  rotation: [0, 0, Math.sin(Math.PI / 12), Math.cos(Math.PI / 12)],
  density: 8.9,
  bounce: 0.3,
  ...extra
})

test('a tipped coin falls onto a table, settles flat, and stays there', async () => {
  const r = await simulate({ bodies: [table(), coin('c', 0, 200)], fps: 30, frames: 120 })
  const t = r.tracks.get('c')!
  const last = 119 * 7
  // The table's top is at -180; the coin is 12 px thick.
  assert.ok(Math.abs(t[last + 1] - -174) < 1.5, `rests on the table (y ${t[last + 1].toFixed(2)})`)
  // Flat: its axis (local y) points up again.
  const [qx, qy, qz, qw] = [t[last + 3], t[last + 4], t[last + 5], t[last + 6]]
  const upY = 1 - 2 * (qx * qx + qz * qz)
  assert.ok(Math.abs(upY) > 0.99, `lies flat (axis·up ${upY.toFixed(3)})`)
  assert.ok(r.settled.has('c'), 'settles')
  assert.ok(r.settled.get('c')! < 100, `settles within about three seconds (frame ${r.settled.get('c')})`)
  // The table never moves.
  const tb = r.tracks.get('table')!
  assert.equal(tb[last + 1], -200)
})

test('the same input gives the same motion, and spawned bodies wait their turn', async () => {
  const spec = (): BodySpec[] => [table(), coin('a', -30, 150), coin('b', 30, 300, { spawn: 1 })]
  const one = await simulate({ bodies: spec(), fps: 30, frames: 60 })
  const two = await simulate({ bodies: spec(), fps: 30, frames: 60 })
  assert.deepEqual(Array.from(one.tracks.get('a')!), Array.from(two.tracks.get('a')!))
  const b = one.tracks.get('b')!
  // Before second 1 it hangs where it starts; after, it falls.
  assert.equal(b[29 * 7 + 1], 300)
  assert.ok(b[59 * 7 + 1] < 250, `falls after spawning (y ${b[59 * 7 + 1].toFixed(1)})`)
})

test('coins pile up instead of passing through each other', async () => {
  const bodies: BodySpec[] = [table()]
  for (let i = 0; i < 6; i++) bodies.push(coin(`c${i}`, (i % 2) * 6, 100 + i * 40, { rotation: [0, 0, 0, 1] }))
  const r = await simulate({ bodies, fps: 30, frames: 120 })
  const ys = bodies.slice(1).map((b) => r.tracks.get(b.id)![119 * 7 + 1]).sort((a, b) => a - b)
  // A stack: each about one coin thickness (12 px) above the last.
  for (let i = 1; i < ys.length; i++) assert.ok(ys[i] - ys[i - 1] > 9, `stacked (${ys.map((y) => y.toFixed(1)).join(', ')})`)
})

test('fields: wind carries light things, drag slows them, attract pulls', async () => {
  const leaf: BodySpec = {
    id: 'leaf',
    kind: 'active',
    collide: false,
    colliders: [{ shape: { type: 'box', hx: 10, hy: 1, hz: 10 } }],
    position: [0, 0, 0],
    rotation: [0, 0, 0, 1],
    density: 0.3
  }
  const r = await simulate({ bodies: [leaf], fps: 30, frames: 60, gravity: [0, 0, 0], fields: [{ kind: 'wind', strength: 300, direction: [1, 0, 0] }] })
  const x = r.tracks.get('leaf')![59 * 7]
  assert.ok(x > 300 && x < 600, `blown along x (${x.toFixed(0)} px in 2 s at up to 300 px/s)`)
  assert.deepEqual(fieldAccel({ kind: 'drag', strength: 2 }, [0, 0, 0], [10, 0, 0], 0), [-20, -0, -0])
  const a = fieldAccel({ kind: 'attract', strength: 100, position: [100, 0, 0] }, [0, 0, 0], [0, 0, 0], 0)
  assert.ok(Math.abs(a[0] - 100) < 1e-9 && a[1] === 0)
})

test('planEmit spreads copies over time and a cone, the same each time', () => {
  const e = { count: 20, start: 0.5, end: 1.5, at: [0, 300, 0] as [number, number, number], area: [50, 0, 20] as [number, number, number], speed: 200, direction: [0, -1, 0] as [number, number, number], spread: 20, seed: 3 }
  const a = planEmit(e), b = planEmit(e)
  assert.deepEqual(a, b)
  assert.equal(a.length, 20)
  assert.equal(a[0].spawn, 0.5)
  assert.equal(a[19].spawn, 1.5)
  for (const p of a) {
    assert.ok(Math.abs(p.position[0]) <= 50 && Math.abs(p.position[2]) <= 20 && p.position[1] === 300)
    const s = Math.hypot(...p.velocity)
    assert.ok(Math.abs(s - 200) < 1e-6)
    // Within 20 degrees of straight down.
    assert.ok(-p.velocity[1] / s >= Math.cos((20 * Math.PI) / 180) - 1e-9)
    assert.ok(Math.abs(Math.hypot(...p.rotation) - 1) < 1e-9)
  }
})
