// Changing the shape of a model in the 3D space's edit mode: what the pointer,
// a locked axis and typed numbers come to, as the same edits the panel and the
// AI use (edit-ops.ts), so one of them lands as one undo step.

import { Quaternion, Vector3 } from 'three'
import { regionNormal, selectionCentre, type EditOp, type EditSelection } from '../edit-ops'
import type { EditCache } from '../mesh-tool'
import { faceStarts } from '../poly'
import { flyAxes, flyProject, flyScale, type Fly } from './fly'
import { AXIS, fromSpace, moveBy, sideAlong, typedNumber, wentAlong, type MoveKind, type MoveState } from './move'

export type ShapeKind = MoveKind | 'extrude' | 'inset' | 'bevel' | 'loop'

export interface ShapeWork {
  cache: EditCache
  /** What was picked when it began. */
  sel: EditSelection
  kind: ShapeKind
  /** Bevel: how many strips. Loop cut: how many cuts. The wheel changes it. */
  count: number
  /** Loop cut: the face it runs through and where on it. */
  at: { face: number; point: Vector3 } | null
  /** Which way the picked faces look, in the world. */
  normal: Vector3
  /** How far points further away come along, the model's pixels. */
  falloff: number
}

/** The middle of what is picked, in the world. */
export const pickedMiddle = (c: EditCache, sel: EditSelection, mesh = c.mesh): Vector3 | null => (sel.verts.size ? selectionCentre(mesh, sel.verts).applyMatrix4(c.toWorld) : null)

export function startWork(cache: EditCache, sel: EditSelection, kind: ShapeKind, falloff: number): ShapeWork {
  const n = sel.faces.size ? regionNormal(cache.mesh, sel.faces, faceStarts(cache.mesh)) : new Vector3(0, 1, 0)
  return { cache, sel, kind, count: kind === 'bevel' ? 3 : 1, at: null, normal: n.transformDirection(cache.toWorld), falloff }
}

const NAMES: Record<ShapeKind, string> = { move: 'Move', turn: 'Turn', size: 'Size', extrude: 'Extrude', inset: 'Inset', bevel: 'Bevel', loop: 'Loop cut' }
export const workLabel = (k: ShapeKind): string => (k === 'turn' ? 'Rotate' : k === 'size' ? 'Scale' : NAMES[k])

const num = (v: number): string => (Math.abs(v) < 1 ? v.toFixed(3) : v.toFixed(1))

/** The edits the pointer describes now, and what to say about them. No edits: nothing would change yet. */
export function workOps(w: ShapeWork, m: MoveState, f: Fly, width: number, height: number): { ops: EditOp[]; say: string } {
  const { toWorld, toLocal } = w.cache, grown = toWorld.getMaxScaleOnAxis(), typed = typedNumber(m.typed)
  const here = m.pivot.clone().applyMatrix4(toLocal)
  /** A step in the world as the model's own. */
  const local = (d: Vector3): [number, number, number] => m.pivot.clone().add(d).applyMatrix4(toLocal).sub(here).toArray()
  const more = w.falloff > 0 ? { proportional: w.falloff } : {}
  const lock = m.lock ? (m.lock.others ? ` on ${(['x', 'y', 'z'] as const).filter((a) => a !== m.lock!.axis).join(' and ').toUpperCase()}` : ` along ${m.lock.axis.toUpperCase()}`) : ''
  const px = flyScale(f, height, Math.max(1e-6, f.ortho ? f.dist : flyProject(f, m.pivot, width, height).depth)) / grown
  if (w.kind === 'loop') {
    const say = `Loop cut  ${w.count} ${w.count > 1 ? 'cuts' : 'cut'}  ·  wheel for more, click to cut`
    return { ops: w.at ? [{ op: 'loop_cut', face: w.at.face, point: w.at.point.toArray(), cuts: w.count }] : [], say }
  }
  if (w.kind === 'inset' || w.kind === 'bevel') {
    // Toward the middle insets further, away from it bevels wider.
    const c = flyProject(f, m.pivot, width, height), off = (p: { x: number; y: number }): number => Math.hypot(p.x - c.x, p.y - c.y)
    // Begun in the middle there is no way in, so any way counts.
    const way = w.kind === 'inset' ? (off(m.from) < 24 ? Math.max(0, off(m.to) - off(m.from)) : off(m.from) - off(m.to)) : off(m.to) - off(m.from)
    const d = Math.max(0, typed ?? way * px)
    if (w.kind === 'inset') return { ops: d > 1e-6 ? [{ op: 'inset', thickness: d }] : [], say: `Inset  ${num(d)}` }
    return { ops: d > 1e-6 ? [{ op: 'bevel', width: d, segments: w.count }] : [], say: `Bevel  ${num(d)}  ·  ${w.count} ${w.count > 1 ? 'strips' : 'strip'}, wheel for more` }
  }
  if (w.kind === 'extrude') {
    if (!m.lock) {
      const d = typed ?? wentAlong(f, m.pivot, w.normal, m.from, m.to, width, height) / grown
      return { ops: Math.abs(d) > 1e-6 ? [{ op: 'extrude', distance: d }] : [], say: `Extrude  ${num(d)}` }
    }
    const r = moveBy({ ...m, kind: 'move' }, f, width, height), by = r.by as Vector3
    return { ops: by.length() > 1e-6 ? [{ op: 'extrude', distance: 0 }, { op: 'move', by: local(fromSpace(by)) }] : [], say: `Extrude${lock}  X ${num(by.x)}  Y ${num(by.y)}  Z ${num(by.z)}` }
  }
  const r = moveBy(m, f, width, height)
  if (m.kind === 'move') {
    const by = r.by as Vector3
    return { ops: by.length() > 1e-6 ? [{ op: 'move', by: local(fromSpace(by)), ...more }] : [], say: `Move${lock}  X ${num(by.x)}  Y ${num(by.y)}  Z ${num(by.z)}` }
  }
  const by = r.by as number
  if (m.kind === 'turn') {
    const axis = m.lock ? AXIS[m.lock.axis] : flyAxes(f).ahead.negate()
    return { ops: Math.abs(by) > 1e-6 ? [{ op: 'rotate', around: local(axis), degrees: by, ...more }] : [], say: `Turn${lock}  ${num(by)}°` }
  }
  let k: number | [number, number, number] = by
  if (m.lock) {
    // One way only: the model's own direction that runs along the axis, so it never goes askew.
    const turn = new Quaternion(), s: [number, number, number] = [1, 1, 1]
    toWorld.decompose(new Vector3(), turn, new Vector3())
    for (const a of ['x', 'y', 'z'] as const) if ((a === m.lock.axis) !== m.lock.others) s[sideAlong(turn, a)] = by
    k = s
  }
  return { ops: Math.abs(by - 1) > 1e-6 ? [{ op: 'scale', by: k, ...more }] : [], say: `Size${lock}  ${num(by)}` }
}
