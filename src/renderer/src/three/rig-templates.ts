// Rig templates: where a character's joints and bones go.

import { newId } from '../engine/geom'
import type { BoneData, Vec3 } from './types'

export interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
  z: number
}

export type Joints = Record<string, Vec3>

/**
 * Where a biped's joints go: markers where given, else from the box with
 * mascot proportions (a big head, short legs). `_l` is the character's left,
 * on the right of the canvas when it faces you.
 */
export function bipedJoints(box: Box, markers: Record<string, Vec3>): Joints {
  const w = box.x1 - box.x0, h = box.y1 - box.y0
  const cx = (box.x0 + box.x1) / 2, z = box.z
  const at = (x: number, y: number): Vec3 => ({ x, y, z })
  const j: Joints = {
    head_top: at(cx, box.y0),
    neck: at(cx, box.y0 + h * 0.4),
    chest: at(cx, box.y0 + h * 0.5),
    hips: at(cx, box.y0 + h * 0.7),
    shoulder_l: at(cx + w * 0.22, box.y0 + h * 0.46),
    elbow_l: at(cx + w * 0.36, box.y0 + h * 0.56),
    wrist_l: at(cx + w * 0.44, box.y0 + h * 0.66),
    hand_l: at(cx + w * 0.48, box.y0 + h * 0.72),
    hip_l: at(cx + w * 0.12, box.y0 + h * 0.74),
    knee_l: at(cx + w * 0.13, box.y0 + h * 0.86),
    ankle_l: at(cx + w * 0.13, box.y0 + h * 0.97),
    toe_l: at(cx + w * 0.13, box.y1)
  }
  j.toe_l = { ...j.toe_l, z: z + Math.max(8, h * 0.06) }
  // The right side mirrors the left about the middle.
  for (const k of Object.keys(j)) if (k.endsWith('_l')) j[`${k.slice(0, -2)}_r`] = { ...j[k], x: 2 * cx - j[k].x }
  for (const [k, v] of Object.entries(markers)) j[k] = v
  // A marker given on one side only is mirrored to the other.
  for (const [k, v] of Object.entries(markers)) {
    const other = k.endsWith('_l') ? `${k.slice(0, -2)}_r` : k.endsWith('_r') ? `${k.slice(0, -2)}_l` : null
    if (other && !(other in markers)) j[other] = { ...v, x: 2 * cx - v.x }
  }
  return j
}

/** The bones of a biped between its joints, parents first. */
/** IK on the legs (feet stay planted), on arms and legs, or none. */
export type IkChoice = 'legs' | 'all' | 'none'

export function bipedBones(j: Joints, ik: IkChoice | boolean = 'legs'): BoneData[] {
  const ikArms = ik === true || ik === 'all'
  const ikLegs = ikArms || ik === 'legs'
  const bones: BoneData[] = []
  const add = (name: string, head: Vec3, tail: Vec3, parent?: string, extra: Partial<BoneData> = {}): string => {
    const id = newId('bone')
    bones.push({ id, name, head: { ...head }, tail: { ...tail }, ...(parent ? { parent } : {}), ...extra })
    return id
  }
  const hips = add('hips', j.hips, { ...j.hips, y: j.hips.y - Math.max(4, (j.hips.y - j.chest.y) * 0.4) })
  const spine = add('spine', bones[0].tail, j.chest, hips)
  const chest = add('chest', j.chest, j.neck, spine)
  const neck = add('neck', j.neck, { ...j.neck, y: j.neck.y - Math.max(3, (j.neck.y - j.head_top.y) * 0.12) }, chest)
  add('head', bones[bones.length - 1].tail, j.head_top, neck)
  for (const s of ['l', 'r'] as const) {
    const side = s === 'l' ? 'L' : 'R'
    const shoulder = add(`shoulder.${side}`, { ...j.chest, x: (j.chest.x * 2 + j[`shoulder_${s}`].x) / 3, y: j[`shoulder_${s}`].y }, j[`shoulder_${s}`], chest)
    const upper = add(`upper_arm.${side}`, j[`shoulder_${s}`], j[`elbow_${s}`], shoulder)
    const lower = add(`forearm.${side}`, j[`elbow_${s}`], j[`wrist_${s}`], upper)
    add(`hand.${side}`, j[`wrist_${s}`], j[`hand_${s}`], lower)
    const thigh = add(`thigh.${side}`, j[`hip_${s}`], j[`knee_${s}`], hips)
    const shin = add(`shin.${side}`, j[`knee_${s}`], j[`ankle_${s}`], thigh)
    add(`foot.${side}`, j[`ankle_${s}`], j[`toe_${s}`], shin)
    const len = (a: Vec3, b: Vec3): number => Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z)
    if (ikArms) {
      const handLen = Math.max(4, len(j[`wrist_${s}`], j[`hand_${s}`]))
      const handIk = add(`hand_ik.${side}`, j[`wrist_${s}`], { ...j[`wrist_${s}`], y: j[`wrist_${s}`].y + handLen }, undefined, { deform: false })
      bones.find((b) => b.id === lower)!.ik = { target: handIk, chain: 2 }
    }
    if (ikLegs) {
      const footIk = add(`foot_ik.${side}`, j[`ankle_${s}`], { ...j[`ankle_${s}`], z: j[`ankle_${s}`].z + Math.max(4, len(j[`ankle_${s}`], j[`toe_${s}`])) }, undefined, { deform: false })
      // Knees bend forward, whatever way a straight leg would have picked.
      const knee = j[`knee_${s}`], out = 0.7 * (len(j[`hip_${s}`], knee) + len(knee, j[`ankle_${s}`]))
      const pole = add(`knee_pole.${side}`, { ...knee, z: knee.z + out }, { ...knee, z: knee.z + out * 1.15 }, undefined, { deform: false })
      bones.find((b) => b.id === shin)!.ik = { target: footIk, chain: 2, pole }
    }
  }
  return bones
}

/** A chain of `count` bones from one point to another (tails, antennae, ropes). */
export function chainBones(from: Vec3, to: Vec3, count: number, prefix: string, parent?: string): BoneData[] {
  const out: BoneData[] = []
  for (let i = 0; i < count; i++) {
    const a = i / count, b = (i + 1) / count
    const lerp = (t: number): Vec3 => ({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t, z: from.z + (to.z - from.z) * t })
    const id = newId('bone')
    out.push({ id, name: `${prefix}.${String(i + 1).padStart(3, '0')}`, head: lerp(a), tail: lerp(b), ...(i ? { parent: out[i - 1].id } : parent ? { parent } : {}) })
  }
  return out
}

