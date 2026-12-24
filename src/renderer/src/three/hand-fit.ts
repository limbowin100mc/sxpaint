// Finds the fingers of a hand in its mesh and lays bones along them. Going
// down from the points farthest along the surface from the wrist, every
// fingertip starts a patch of its own, and the patches meet where the fingers
// join the palm: that gives the tips, the roots and the run of each finger.

import { Vector3 } from 'three'

export interface Finger {
  name: 'thumb' | 'index' | 'middle' | 'ring' | 'pinky'
  /** Knuckle, two joints and the tip, in the space of the points. */
  joints: [Vector3, Vector3, Vector3, Vector3]
  /** Which way it curls: toward the palm. */
  palm: Vector3
}

/**
 * The fingers of one hand. `wrist` to `along` is the hand bone; only what
 * lies beyond the wrist and nearer to it than to `others` (the other wrist)
 * counts. Empty when the mesh has no fingers to speak of.
 */
export function findFingers(points: Float32Array, indices: ArrayLike<number> | null, wrist: Vector3, along: Vector3, others: Vector3[] = []): Finger[] {
  const dir = along.clone().sub(wrist)
  const length = dir.length()
  if (length < 1e-6) return []
  dir.normalize()
  // One of each place, only past the wrist.
  const n = points.length / 3
  const place = new Int32Array(n).fill(-1)
  const seen = new Map<string, number>()
  const P: Vector3[] = []
  const v = new Vector3()
  for (let i = 0; i < n; i++) {
    v.fromArray(points, i * 3)
    const d = v.distanceTo(wrist)
    if (d > length * 4 || v.clone().sub(wrist).dot(dir) < -length * 0.15 || others.some((o) => o.distanceTo(v) < d)) continue
    const key = `${Math.round(v.x * 1e3)},${Math.round(v.y * 1e3)},${Math.round(v.z * 1e3)}`
    let k = seen.get(key)
    if (k === undefined) {
      seen.set(key, (k = P.length))
      P.push(v.clone())
    }
    place[i] = k
  }
  if (P.length < 60) return []
  const near: Map<number, number>[] = P.map(() => new Map())
  const count = indices ? indices.length : n
  for (let t = 0; t + 2 < count; t += 3) for (let k = 0; k < 3; k++) {
    const a = place[indices ? indices[t + k] : t + k], b = place[indices ? indices[t + ((k + 1) % 3)] : t + ((k + 1) % 3)]
    if (a < 0 || b < 0 || a === b) continue
    const l = P[a].distanceTo(P[b])
    near[a].set(b, l)
    near[b].set(a, l)
  }
  // The largest piece: nails and rings are pieces of their own.
  const piece = new Int32Array(P.length).fill(-1)
  let best = -1, most = 0
  for (let i = 0, id = 0; i < P.length; i++) {
    if (piece[i] >= 0) continue
    const list = [i]
    piece[i] = id
    for (let q = 0; q < list.length; q++) for (const j of near[list[q]].keys()) if (piece[j] < 0) {
      piece[j] = id
      list.push(j)
    }
    if (list.length > most) {
      most = list.length
      best = id
    }
    id++
  }
  // The way from the wrist over the surface.
  const D = new Float64Array(P.length).fill(Infinity)
  const heap = new Heap()
  const reach = P.reduce((m, p, i) => (piece[i] === best ? Math.min(m, p.clone().sub(wrist).dot(dir)) : m), Infinity)
  P.forEach((p, i) => {
    if (piece[i] === best && p.clone().sub(wrist).dot(dir) < reach + length * 0.12) {
      D[i] = 0
      heap.push(i, 0)
    }
  })
  for (let i = heap.pop(); i; i = heap.pop()) {
    if (i[1] > D[i[0]]) continue
    for (const [j, l] of near[i[0]]) if (i[1] + l < D[j]) {
      D[j] = i[1] + l
      heap.push(j, D[j])
    }
  }
  const order = P.map((_, i) => i).filter((i) => piece[i] === best && Number.isFinite(D[i])).sort((a, b) => D[b] - D[a])
  if (!order.length) return []
  const longest = D[order[0]]

  // Patches grow downward from their tips; where two meet, the shorter one ends.
  interface Patch { tip: number; root: number; members: number[]; into: Patch | null }
  const of = new Map<number, Patch>()
  const top = (p: Patch): Patch => {
    while (p.into) p = p.into
    return p
  }
  const done: Patch[] = []
  const least = longest * 0.12
  let first = 0
  for (const i of order) {
    const touch = new Set<Patch>()
    for (const j of near[i].keys()) {
      const p = of.get(j)
      if (p) touch.add(top(p))
    }
    if (!touch.size) {
      of.set(i, { tip: i, root: 0, members: [i], into: null })
      continue
    }
    const list = [...touch].sort((a, b) => D[b.tip] - D[a.tip])
    const keep = list[0]
    for (const p of list.slice(1)) {
      if (D[p.tip] - D[i] > least) {
        // Two fingers end here: the one that goes on is a finger down to its first meeting only.
        done.push({ ...p, root: D[i], members: p.members.slice() })
        if (!keep.root) {
          keep.root = D[i]
          done.push({ ...keep, members: keep.members.slice() })
        }
        first = Math.max(first, D[i])
      }
      p.into = keep
      if (!keep.root) for (const m of p.members) keep.members.push(m)
    }
    if (!keep.root) keep.members.push(i)
    of.set(i, keep)
  }
  const tips = done.sort((a, b) => D[b.tip] - b.root - (D[a.tip] - a.root)).slice(0, 5)
  if (tips.length < 3) return []

  const run = tips.map((t) => {
    const span = D[t.tip] - t.root
    // The middle of the ring of points at a share of the way from root to tip.
    const at = (f: number): Vector3 => {
      const c = new Vector3()
      let w = 0
      for (const m of t.members) {
        const off = Math.abs((D[m] - t.root) / span - f)
        if (off < 0.09) {
          c.add(P[m])
          w++
        }
      }
      return w ? c.divideScalar(w) : P[t.tip].clone()
    }
    return { t, span, at, root: at(0.05), tip: P[t.tip].clone() }
  })
  // The thumb leaves the hand nearest the wrist.
  run.sort((a, b) => a.t.root - b.t.root)
  const thumb = run[0]
  const rest = run.slice(1)
  let far = rest[0]
  for (const r of rest) if (r.root.distanceTo(thumb.root) > far.root.distanceTo(thumb.root)) far = r
  const across = far.root.clone().sub(thumb.root)
  rest.sort((a, b) => a.root.clone().sub(b.root).dot(across))
  const names: Finger['name'][] = rest.length >= 4 ? ['index', 'middle', 'ring', 'pinky'] : rest.length === 3 ? ['index', 'middle', 'pinky'] : ['index', 'middle']

  // The palm faces the way relaxed fingers bend; a flat hand's palm is on the thumb's side.
  const flat = rest[0].root.clone().sub(wrist).cross(rest[rest.length - 1].root.clone().sub(wrist)).normalize()
  let bend = 0
  for (const r of rest) bend += r.tip.clone().sub(r.at(0.6)).normalize().sub(r.at(0.4).sub(r.root).normalize()).dot(flat)
  bend /= rest.length
  if (Math.abs(bend) < 0.08) bend = thumb.tip.clone().sub(rest[0].root).dot(flat)
  const palm = flat.multiplyScalar(bend < 0 ? -1 : 1)

  const out: Finger[] = rest.map((r, i) => {
    const way = r.at(0.3).sub(r.root).normalize()
    // The knuckle sits in the hand, behind where the fingers part.
    return { name: names[i], joints: [r.root.clone().addScaledVector(way, -0.28 * r.span), r.at(0.33), r.at(0.68), r.tip], palm: palm.clone() }
  })
  // The thumb curls across the palm, toward the other fingers.
  const toward = rest[Math.min(1, rest.length - 1)].root.clone().sub(thumb.root).normalize().add(palm).normalize()
  out.unshift({ name: 'thumb', joints: [thumb.root.clone().lerp(wrist, 0.55), thumb.at(0.08), thumb.at(0.55), thumb.tip], palm: toward })
  return out
}

/** The roll (degrees) that points a bone's own z axis as near `toward` as it goes, so turning about x curls it that way. */
export function rollToward(head: Vector3, tail: Vector3, toward: Vector3, frame: (head: Vector3, tail: Vector3) => { x: Vector3; z: Vector3 }): number {
  const { x, z } = frame(head, tail)
  return (Math.atan2(toward.dot(x), toward.dot(z)) * 180) / Math.PI
}

class Heap {
  private a: [number, number][] = []
  push(i: number, d: number): void {
    const a = this.a
    let k = a.length
    a.push([i, d])
    while (k) {
      const p = (k - 1) >> 1
      if (a[p][1] <= a[k][1]) break
      ;[a[p], a[k]] = [a[k], a[p]]
      k = p
    }
  }
  pop(): [number, number] | undefined {
    const a = this.a
    const out = a[0], last = a.pop()
    if (a.length && last) {
      a[0] = last
      for (let k = 0; ; ) {
        let c = k * 2 + 1
        if (c >= a.length) break
        if (c + 1 < a.length && a[c + 1][1] < a[c][1]) c++
        if (a[k][1] <= a[c][1]) break
        ;[a[k], a[c]] = [a[c], a[k]]
        k = c
      }
    }
    return out
  }
}
