// The flat layout of a model as plain maths: which corners go along with what
// is picked, the island round a face, and moving, turning and sizing them.

import type { EditSelection } from '../edit-ops'
import { faceStarts, type PolyMesh } from '../poly'
import { typedNumber } from './move'

export interface UvMove {
  kind: 'move' | 'turn' | 'size'
  from: { u: number; v: number }
  to: { u: number; v: number }
  mid: { u: number; v: number }
  lock: 'x' | 'y' | null
  typed: string
  /** Whole steps (Ctrl). */
  snap: boolean
  /** Filled in: the read-out. */
  say: string
}

const spotsOf = new WeakMap<Float32Array, Uint32Array>()

/** For each face corner the first one at the same place of the layout that is also the same point of the model. */
export function spots(m: PolyMesh): Uint32Array {
  const uv = m.uv!, had = spotsOf.get(uv)
  if (had) return had
  const out = new Uint32Array(m.verts.length), first = new Int32Array(m.pos.length / 3).fill(-1), next = new Int32Array(m.verts.length).fill(-1)
  for (let i = 0; i < m.verts.length; i++) {
    const v = m.verts[i]
    let j = first[v]
    while (j >= 0 && (Math.abs(uv[j * 2] - uv[i * 2]) > 1e-5 || Math.abs(uv[j * 2 + 1] - uv[i * 2 + 1]) > 1e-5)) j = next[j]
    if (j >= 0) out[i] = j
    else {
      out[i] = i
      next[i] = first[v]
      first[v] = i
    }
  }
  spotsOf.set(uv, out)
  return out
}

/**
 * The face corners that move with what is picked, with the corners they lie
 * on, so that nothing tears. `mine`: only these spots of the picked points,
 * where they were picked on the layout itself.
 */
export function corners(m: PolyMesh, sel: EditSelection, faces: boolean, mine?: Set<number>): Uint32Array {
  if (!m.uv) return new Uint32Array(0)
  const starts = faceStarts(m), at = spots(m), on = new Uint8Array(m.verts.length), out: number[] = []
  if (faces) for (const f of sel.faces) for (let i = starts[f]; i < starts[f + 1]; i++) on[at[i]] = 1
  else for (let i = 0; i < m.verts.length; i++) if (sel.verts.has(m.verts[i]) && (!mine || mine.has(at[i]))) on[at[i]] = 1
  for (let i = 0; i < m.verts.length; i++) if (on[at[i]]) out.push(i)
  return Uint32Array.from(out)
}

/** Every face that hangs together with one on the layout. */
export function island(m: PolyMesh, face: number): number[] {
  const starts = faceStarts(m), at = spots(m), n = m.verts.length, sides = new Map<number, number[]>()
  const edges = (f: number): number[] => {
    const out: number[] = []
    for (let i = starts[f]; i < starts[f + 1]; i++) {
      const a = at[i], b = at[i + 1 < starts[f + 1] ? i + 1 : starts[f]]
      out.push(Math.min(a, b) * n + Math.max(a, b))
    }
    return out
  }
  for (let f = 0; f < m.counts.length; f++) for (const e of edges(f)) {
    const have = sides.get(e)
    if (have) have.push(f)
    else sides.set(e, [f])
  }
  const seen = new Set([face]), todo = [face]
  while (todo.length) for (const e of edges(todo.pop()!)) for (const f of sides.get(e)!) if (!seen.has(f)) {
    seen.add(f)
    todo.push(f)
  }
  return [...seen]
}

export function moveUv(uv: Float32Array, list: Uint32Array, m: UvMove): Float32Array {
  const out = uv.slice(), typed = typedNumber(m.typed), { mid } = m, n = (v: number): string => v.toFixed(3)
  if (m.kind === 'move') {
    let du = m.lock === 'y' ? 0 : m.to.u - m.from.u, dv = m.lock === 'x' ? 0 : m.to.v - m.from.v
    if (m.snap) [du, dv] = [Math.round(du * 32) / 32, Math.round(dv * 32) / 32]
    if (typed !== null) [du, dv] = m.lock === 'y' ? [0, -typed] : [typed, 0]
    for (const i of list) {
      out[i * 2] += du
      out[i * 2 + 1] += dv
    }
    // Up is up: the picture's own rows run down.
    m.say = `Move${m.lock ? ` along ${m.lock.toUpperCase()}` : ''}  X ${n(du)}  Y ${n(-dv)}`
    return out
  }
  const a = { u: m.from.u - mid.u, v: m.from.v - mid.v }, b = { u: m.to.u - mid.u, v: m.to.v - mid.v }
  if (m.kind === 'turn') {
    let deg = (-Math.atan2(a.u * b.v - a.v * b.u, a.u * b.u + a.v * b.v) * 180) / Math.PI
    if (m.snap) deg = Math.round(deg / 5) * 5
    if (typed !== null) deg = typed
    const t = (-deg * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t)
    for (const i of list) {
      const u = uv[i * 2] - mid.u, v = uv[i * 2 + 1] - mid.v
      out[i * 2] = mid.u + u * c - v * s
      out[i * 2 + 1] = mid.v + u * s + v * c
    }
    m.say = `Turn  ${deg.toFixed(1)}°`
    return out
  }
  let k = typed ?? Math.hypot(b.u, b.v) / Math.max(1e-4, Math.hypot(a.u, a.v))
  if (m.snap && typed === null) k = Math.round(k * 10) / 10
  for (const i of list) {
    if (m.lock !== 'y') out[i * 2] = mid.u + (uv[i * 2] - mid.u) * k
    if (m.lock !== 'x') out[i * 2 + 1] = mid.v + (uv[i * 2 + 1] - mid.v) * k
  }
  m.say = `Size${m.lock ? ` along ${m.lock.toUpperCase()}` : ''}  ${n(k)}`
  return out
}
