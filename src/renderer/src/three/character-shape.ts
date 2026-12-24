// A character's build and face as sliders. A slider moves points in two steps:
// smooth fields first (a nose, a jaw, a belly), then each bone's own stretch
// (a longer shin, a thicker arm), blended by the skin weights. Clothes, hair
// and bones go through the same map as the body, so everything keeps fitting.
// The map can be undone point by point, so a character stores its slider
// values and its first bones, not a second copy of its meshes.

import { Matrix3, Vector3 } from 'three'

export const FACE_SLIDERS = {
  face_width: 'Face width', head_height: 'Skull height', forehead: 'Forehead', brow_ridge: 'Brow ridge', brow_height: 'Brow height',
  eye_size: 'Eye size', eye_spacing: 'Eye spacing', eye_height: 'Eye height', eye_tilt: 'Eye tilt',
  nose_length: 'Nose length', nose_width: 'Nose width', nose_size: 'Nose size', nose_bridge: 'Nose bridge', nose_tip: 'Nose tip',
  cheekbones: 'Cheekbones', cheeks: 'Cheeks', mouth_width: 'Mouth width', mouth_height: 'Mouth height', lips: 'Lips',
  jaw_width: 'Jaw width', chin_length: 'Chin length', chin_forward: 'Chin forward', ear_size: 'Ear size', ears_out: 'Ears out'
} as const
export const BUILD_SLIDERS = {
  height: 'Height', weight: 'Weight', muscle: 'Muscle', shoulders: 'Shoulders', chest: 'Chest', belly: 'Belly', hips: 'Hips',
  arms: 'Arm thickness', legs: 'Leg thickness', neck: 'Neck thickness', arm_length: 'Arm length', leg_length: 'Leg length', torso_length: 'Torso length', neck_length: 'Neck length',
  head_size: 'Head size', hand_size: 'Hand size', foot_size: 'Foot size'
} as const
export type FaceSlider = keyof typeof FACE_SLIDERS
export type BuildSlider = keyof typeof BUILD_SLIDERS
export type FaceValues = Partial<Record<FaceSlider, number>>
export type BuildValues = Partial<Record<BuildSlider, number>>

/** Where a head is: the point 6 cm behind the middle of the eyes, and how many units its centimetre is. */
export interface HeadPlace {
  x: number
  y: number
  z: number
  /** Units of the space per centimetre of an ordinary head (eyes 6.4 cm apart). */
  cm: number
  /** The lower face's height against an ordinary one (the nose tip 3.8 cm below the eyes). */
  low: number
}

/** The eyeballs of an ordinary head, head centimetres from HeadPlace. */
export const EYE = { x: 3.2, y: 0, z: 6.12 }

export interface ShapeBone {
  id: string
  name: string
  parent?: string
  head: Vector3
  tail: Vector3
  deform: boolean
  /** What a chain of inverse kinematics reaches for. */
  ikTarget?: string
  ikPole?: string
}

export interface ShapeSetup {
  head: HeadPlace | null
  bones: ShapeBone[]
  /** The height of the floor the character stands on. */
  ground: number
}

export type BoneRole = 'pelvis' | 'spine' | 'chest' | 'neck' | 'head' | 'shoulder' | 'arm' | 'hand' | 'leg' | 'foot' | 'none'

/** What a bone is, from its name and place in the skeleton. */
export function boneRole(name: string, last = false): BoneRole {
  const n = name.toLowerCase()
  if (/thumb|index|middle|ring|pinky|finger|hand|wrist|palm/.test(n)) return 'hand'
  if (/toe|foot|ankle|heel|ball/.test(n)) return 'foot'
  if (/clavicle|collar|shoulder/.test(n)) return 'shoulder'
  if (/arm|elbow/.test(n)) return 'arm'
  if (/thigh|shin|calf|leg|knee/.test(n)) return 'leg'
  if (/head|skull|jaw|eye|hair/.test(n)) return 'head'
  if (/neck/.test(n)) return 'neck'
  if (/pelvis|hips?\b|root/.test(n)) return 'pelvis'
  if (/chest|ribs|upper_?body/.test(n)) return 'chest'
  if (/spine|torso|belly|waist|flank/.test(n)) return last ? 'chest' : 'spine'
  return 'none'
}

const clamp = (v: number | undefined): number => (v === undefined || !Number.isFinite(v) ? 0 : Math.max(-1, Math.min(1, v)))
/** 0 before a, 1 after b, smooth between (a may be the larger). */
const ramp = (a: number, b: number, v: number): number => {
  const t = Math.max(0, Math.min(1, (v - a) / (b - a)))
  return t * t * (3 - 2 * t)
}
const bell = (v: number): number => Math.exp(-v * v)

/** Adds the face sliders' push at a point (head centimetres, x mirrored to one side) to `out`. */
function facePush(f: [FaceSlider, number][], x: number, y: number, z: number, out: Vector3): void {
  const blob = (cx: number, cy: number, cz: number, rx: number, ry: number, rz: number): number =>
    Math.exp(-(((x - cx) / rx) ** 2) - ((y - cy) / ry) ** 2 - ((z - cz) / rz) ** 2)
  const eye = (r0: number, r1: number): number => 1 - ramp(r0, r1, Math.hypot(x - EYE.x, y - EYE.y, z - EYE.z))
  for (const [k, v] of f) {
    switch (k) {
      case 'face_width': out.x += x * 0.13 * v * ramp(-14, -9, y); break
      case 'head_height': out.y += Math.max(0, y - 2) * 0.16 * v; break
      case 'forehead': out.z += 0.9 * v * blob(0, 5, 7, 6, 3, 4); break
      case 'brow_ridge': out.z += 0.6 * v * blob(2.8, 1.5, 8, 3.2, 1.2, 2.8); break
      case 'brow_height': out.y += 0.5 * v * blob(3.2, 1.8, 7.6, 3.6, 1.1, 3.4); break
      case 'eye_size': {
        const w = eye(1.6, 3.7) * 0.24 * v
        out.x += (x - EYE.x) * w; out.y += (y - EYE.y) * w; out.z += (z - EYE.z) * w
        break
      }
      case 'eye_spacing': out.x += 0.42 * v * eye(1.6, 3.2); break
      case 'eye_height': out.y += 0.5 * v * eye(1.6, 3.8); break
      case 'eye_tilt': {
        const a = eye(1.6, 3.6) * 0.17 * v, dx = x - EYE.x, dy = y - EYE.y
        out.x += dx * (Math.cos(a) - 1) - dy * Math.sin(a); out.y += dx * Math.sin(a) + dy * (Math.cos(a) - 1)
        break
      }
      case 'nose_length': out.y -= 0.75 * v * ramp(0, -3.4, y) * ramp(-7, -5, y) * bell(x / 2.4) * ramp(6.2, 8.4, z); break
      case 'nose_width': out.x += x * 0.34 * v * bell(x / 2.6) * bell((y + 4) / 2) * ramp(6.2, 8, z); break
      case 'nose_size': out.z += 0.95 * v * bell(x / 1.8) * bell((y + 3.4) / 2.1) * ramp(6.6, 8.8, z); break
      case 'nose_bridge': out.z += 0.6 * v * bell(x / 1.4) * bell((y + 0.6) / 1.7) * ramp(5.5, 7.5, z); break
      case 'nose_tip': out.y += 0.6 * v * blob(0, -3.9, 10, 1.6, 1.3, 1.7); break
      case 'cheekbones': { const w = v * blob(5, -2.6, 5, 2.2, 1.7, 3.2); out.x += 0.55 * w; out.z += 0.4 * w; break }
      case 'cheeks': { const w = v * blob(4.7, -5.8, 5, 2.5, 2.6, 3.6); out.x += 0.85 * w; out.z += 0.4 * w; break }
      case 'mouth_width': out.x += x * 0.24 * v * bell((y + 7.2) / 1.9) * bell(x / 4.2) * ramp(4, 6.5, z); break
      case 'mouth_height': out.y += 0.55 * v * blob(0, -7.2, 8.5, 4.2, 1.6, 3.4); break
      case 'lips': { const w = v * blob(0, -7.2, 8.6, 3, 1.15, 2.4); out.y += (y + 7.2) * 0.42 * w; out.z += 0.32 * w; break }
      case 'jaw_width': out.x += (Math.min(x, 6) / 6) * 1.05 * v * bell((y + 8) / 3.3) * ramp(-4, 1, z); break
      case 'chin_length': out.y -= 1.1 * v * ramp(-6.8, -10.6, y) * ramp(0.5, 5, z) * ramp(-16, -12, y); break
      case 'chin_forward': out.z += 0.95 * v * blob(0, -10, 7.5, 3.4, 2.5, 4.2); break
      case 'ear_size': {
        const w = 0.32 * v * ramp(6.3, 7.4, x) * (1 - ramp(3.2, 5.2, Math.hypot(y + 1.7, z + 1)))
        out.x += (x - 7) * w; out.y += (y + 1.7) * w; out.z += (z + 1) * w
        break
      }
      case 'ears_out': out.x += 1.0 * v * ramp(6.9, 8.8, x) * (1 - ramp(3.2, 5.2, Math.hypot(y + 1.7, z + 1))); break
    }
  }
}

/** One bone's map: p to `to` + S (p - from). */
interface BoneMap {
  from: Vector3
  to: Vector3
  s: Matrix3
}

/** The whole map for one set of slider values. */
export class CharacterShape {
  /** Where each bone starts and ends now, by id. */
  readonly joints = new Map<string, { head: Vector3; tail: Vector3 }>()
  /** Set when a slider of the kind is off zero. */
  readonly facing: boolean
  readonly building: boolean
  private readonly face: [FaceSlider, number][]
  private readonly maps = new Map<string, BoneMap>()
  private readonly torso = new Set<string>()
  private readonly belly: number
  private readonly bust: number
  private readonly mid = new Vector3()
  /** Units per centimetre of an ordinary body, and the heights of belly and chest. */
  private readonly unit: number = 1
  private readonly bellyY: number = 0
  private readonly chestY: number = 0
  /**
   * The trunk's own change goes by height, not by bone: a shirt's hem and the
   * trousers under it follow different bones there, and must not part.
   */
  private readonly trunk: { hip: number; top: number; wide: [number, number, number]; deep: [number, number, number]; tall: number } | null = null

  constructor(private readonly setup: ShapeSetup, build: BuildValues, face: FaceValues) {
    const b = (k: BuildSlider): number => clamp(build[k])
    const w = b('weight'), m = b('muscle')
    const f: FaceValues = { ...face }
    // Weight shows in the face too.
    if (w) f.cheeks = Math.max(-1.6, Math.min(1.6, clamp(face.cheeks) + 0.7 * w))
    this.face = setup.head ? (Object.keys(FACE_SLIDERS) as FaceSlider[]).map((k): [FaceSlider, number] => [k, k === 'cheeks' ? (f.cheeks ?? 0) : clamp(f[k])]).filter(([, v]) => v !== 0) : []
    this.facing = this.face.length > 0
    this.building = Object.values(build).some((v) => clamp(v) !== 0)

    const bones = setup.bones, byId = new Map(bones.map((x) => [x.id, x]))
    // The last spine bone before the neck or shoulders is the chest.
    const isChest = (x: ShapeBone): boolean => bones.some((c) => c.parent === x.id && /neck|clavicle|shoulder|upper_?arm/i.test(c.name))
    const role = new Map(bones.map((x) => [x.id, boneRole(x.name, isChest(x))]))
    const of = (r: BoneRole): ShapeBone[] => bones.filter((x) => x.deform && role.get(x.id) === r)
    for (const x of bones) if (x.deform && ['pelvis', 'spine', 'chest', 'shoulder', 'none'].includes(role.get(x.id)!)) this.torso.add(x.id)
    const hip = of('leg').filter((x) => role.get(x.parent ?? '') !== 'leg'), arm = of('arm').filter((x) => role.get(x.parent ?? '') !== 'arm')
    if (hip.length && arm.length) {
      const mean = (l: ShapeBone[]): Vector3 => l.reduce((a, x) => a.add(x.head), new Vector3()).multiplyScalar(1 / l.length)
      const lo = mean(hip), hi = mean(arm)
      this.mid.copy(lo).lerp(hi, 0.5)
      // Hips to shoulders is about 55 cm on an ordinary adult.
      this.unit = Math.max(1e-6, (hi.y - lo.y) / 55)
      this.bellyY = lo.y + (hi.y - lo.y) * 0.3
      this.chestY = lo.y + (hi.y - lo.y) * 0.8
      // The thighs grow with legs and muscle, and what is worn over the hips has to go with them.
      const hips = 0.14 * b('hips') + 0.15 * w + 0.11 * m + 0.2 * b('legs')
      this.trunk = {
        hip: lo.y, top: hi.y, tall: 0.12 * b('torso_length'),
        wide: [hips, 0.16 * w - 0.02 * m + 0.05 * b('hips'), 0.17 * b('shoulders') + 0.09 * w + 0.1 * m], deep: [hips * 0.8, 0.16 * w, 0.1 * w + 0.08 * m]
      }
    }
    this.belly = b('belly') + 0.8 * w
    this.bust = b('chest') + 0.6 * m + 0.15 * w

    const up = (g: number): number => 1 + g
    const scale = (x: ShapeBone): Matrix3 => {
      const r = role.get(x.id)!
      const upright = (sx: number, sy: number, sz: number): Matrix3 => new Matrix3().set(sx, 0, 0, 0, sy, 0, 0, 0, sz)
      const along = (l: number, g: number): Matrix3 => {
        const a = x.tail.clone().sub(x.head).normalize(), d = l - g
        return new Matrix3().set(g + d * a.x * a.x, d * a.x * a.y, d * a.x * a.z, d * a.y * a.x, g + d * a.y * a.y, d * a.y * a.z, d * a.z * a.x, d * a.z * a.y, g + d * a.z * a.z)
      }
      switch (r) {
        case 'neck': return along(up(0.35 * b('neck_length')), up(0.25 * b('neck') + 0.16 * w + 0.14 * m))
        case 'head': { const s = up(0.16 * b('head_size')); return upright(s, s, s) }
        case 'arm': return along(up(0.14 * b('arm_length')), up(0.3 * b('arms') + 0.2 * w + 0.2 * m))
        case 'leg': return along(up(0.15 * b('leg_length')), up(0.26 * b('legs') + 0.17 * w + 0.12 * m))
        case 'hand': { const s = up(0.18 * b('hand_size')); return upright(s, s, s) }
        case 'foot': { const s = up(0.18 * b('foot_size')); return upright(s, s, s) }
        default: return upright(1, 1, 1)
      }
    }
    const place = (x: ShapeBone, depth = 0): BoneMap => {
      const known = this.maps.get(x.id)
      if (known) return known
      let above = depth < 64 ? byId.get(x.parent ?? '') : undefined
      while (above && !above.deform) above = byId.get(above.parent ?? '')
      const from = x.head.clone()
      const made = { from, to: above ? this.carried(above, place(above, depth + 1), from.clone()) : from.clone(), s: scale(x) }
      this.maps.set(x.id, made)
      return made
    }
    for (const x of bones) if (x.deform) place(x)
    // Everything grows from the floor: the soles stay on it.
    const tall = up(0.15 * b('height'))
    const feet = of('foot').filter((x) => role.get(x.parent ?? '') !== 'foot')
    const drop = feet.length ? Math.min(...feet.map((x) => apply(this.maps.get(x.id)!, new Vector3(x.head.x, setup.ground, x.head.z)).y)) - setup.ground : 0
    const centre = feet.length ? feet.reduce((s, x) => s + x.head.x, 0) / feet.length : this.mid.x
    for (const g of this.maps.values()) {
      g.to.y -= drop
      g.to.set(centre + (g.to.x - centre) * tall, setup.ground + (g.to.y - setup.ground) * tall, this.mid.z + (g.to.z - this.mid.z) * tall)
      g.s.multiplyScalar(tall)
    }
    for (const x of bones) if (x.deform) {
      const g = this.maps.get(x.id)!
      this.joints.set(x.id, { head: this.carried(x, g, x.head.clone()), tail: this.carried(x, g, x.tail.clone()) })
    }
    // Controls stay where they were against what they steer: a chain's end, or its middle joint.
    for (const x of bones) if (!x.deform) {
      const end = bones.find((c) => c.ikTarget === x.id), bend = bones.find((c) => c.ikPole === x.id)
      const by = end ? { was: end.tail, now: this.joints.get(end.id)?.tail } : bend ? { was: bend.head, now: this.joints.get(bend.id)?.head } : null
      const near = by?.now ? null : bones.filter((c) => c.deform).sort((p, q) => p.head.distanceToSquared(x.head) - q.head.distanceToSquared(x.head))[0]
      const move = by?.now ? by.now.clone().sub(by.was) : near ? this.joints.get(near.id)!.head.clone().sub(near.head) : new Vector3()
      this.joints.set(x.id, { head: x.head.clone().add(move), tail: x.tail.clone().add(move) })
    }
  }

  /** Where a bone takes a point of its own. */
  private carried(x: ShapeBone, g: BoneMap, p: Vector3): Vector3 {
    return apply(g, this.torso.has(x.id) ? this.fields(p, 1) : p)
  }

  /** How much of a point the torso carries, from its bones and weights. */
  torsoShare(bones: string[], weights: number[]): number {
    let t = 0
    for (let i = 0; i < bones.length; i++) if (this.torso.has(bones[i])) t += weights[i]
    return t
  }

  /** Step one: the fields. Changes `p`. */
  private fields(p: Vector3, torso: number): Vector3 {
    const h = this.setup.head
    const px = p.x, py = p.y, pz = p.z
    if (h && this.facing) {
      const X = (px - h.x) / h.cm, y0 = (py - h.y) / h.cm, z = (pz - h.z) / h.cm
      const y = y0 < 0 ? y0 / h.low : y0
      if (y > -17 && y < 22 && Math.abs(X) < 20 && z > -20 && z < 20) {
        facePush(this.face, Math.abs(X), y, z, push.set(0, 0, 0))
        p.x += (X < 0 ? -push.x : push.x) * h.cm
        p.y += push.y * (y0 < 0 ? h.low : 1) * h.cm
        p.z += push.z * h.cm
      }
    }
    const tr = this.trunk
    if (torso > 0 && tr) {
      // Three heights, hips, waist and shoulders, with smooth ways between.
      const t = (py - tr.hip) / (tr.top - tr.hip), a = ramp(0, 0.45, t), c = ramp(0.45, 1, t)
      const at = (v: [number, number, number]): number => v[0] + (v[1] - v[0]) * a + (v[2] - v[1]) * c
      p.x += (px - this.mid.x) * at(tr.wide) * torso
      p.z += (pz - this.mid.z) * at(tr.deep) * torso
      p.y += Math.max(0, py - tr.hip) * tr.tall * torso
    }
    if (torso > 0 && (this.belly || this.bust)) {
      const k = this.unit, dx = (px - this.mid.x) / k, dz = (pz - this.mid.z) / k
      const r = Math.hypot(dx, dz) || 1, front = ramp(-6, 7, dz)
      const a = (this.belly > 0 ? 6.5 : 2.6) * this.belly * bell((py - this.bellyY) / k / 13) * front
      const c = 2.4 * this.bust * bell((py - this.chestY) / k / 9) * front * bell(dx / 16)
      const out = (a + c) * k * torso * Math.min(1, r / 6)
      p.x += (dx / r) * out * 0.7
      p.z += (Math.max(0, dz) / r) * out
    }
    return p
  }

  private blend(p: Vector3, bones: string[], weights: number[], back: boolean): Vector3 {
    let total = 0
    A.set(0, 0, 0, 0, 0, 0, 0, 0, 0)
    off.set(0, 0, 0)
    const a = A.elements
    for (let i = 0; i < bones.length; i++) {
      const g = weights[i] > 0 ? this.maps.get(bones[i]) : undefined
      if (!g) continue
      const w = weights[i], s = g.s.elements
      total += w
      for (let k = 0; k < 9; k++) a[k] += s[k] * w
      push.copy(g.from).applyMatrix3(g.s)
      off.x += (g.to.x - push.x) * w
      off.y += (g.to.y - push.y) * w
      off.z += (g.to.z - push.z) * w
    }
    if (!(total > 0)) return p
    off.multiplyScalar(1 / total)
    A.multiplyScalar(1 / total)
    return back ? p.sub(off).applyMatrix3(A.invert()) : p.applyMatrix3(A).add(off)
  }

  /** Moves a point (before any slider) to where the sliders put it. */
  forward(p: Vector3, bones: string[], weights: number[]): Vector3 {
    const t = this.building ? this.torsoShare(bones, weights) : 0
    return this.blend(this.fields(p, t), bones, weights, false)
  }

  /** The other way: where a point was before the sliders. */
  back(p: Vector3, bones: string[], weights: number[]): Vector3 {
    this.blend(p, bones, weights, true)
    const t = this.building ? this.torsoShare(bones, weights) : 0
    if (!this.facing && !(t > 0)) return p
    // The fields move points less than their neighbours are apart, so stepping back by the push closes in.
    const want = p.clone(), q = new Vector3()
    for (let i = 0; i < 160; i++) {
      q.copy(p)
      this.fields(q, t)
      q.sub(want)
      p.sub(q)
      if (q.lengthSq() < 1e-12 * this.scale * this.scale) break
    }
    return p
  }

  private get scale(): number {
    return this.setup.head?.cm ?? this.unit
  }
}

const push = new Vector3(), off = new Vector3(), A = new Matrix3()

function apply(g: BoneMap, p: Vector3): Vector3 {
  return p.sub(g.from).applyMatrix3(g.s).add(g.to)
}

/** Skin weights as CharacterShape wants them, for one point. */
export function pointWeights(bones: string[], weights: Float32Array, i: number, ids: string[], w: number[]): void {
  ids.length = w.length = 0
  for (let k = 0; k < 4; k++) {
    const v = weights[i * 8 + 4 + k], b = bones[weights[i * 8 + k]]
    if (v > 0 && b) {
      ids.push(b)
      w.push(v)
    }
  }
}

/**
 * Sends points and their normals through a map. A normal follows the two
 * directions square to it, so shading stays right wherever the surface turned.
 */
export function mapPoints(points: Float32Array, normals: Float32Array | null, step: number, at: (p: Vector3, i: number) => Vector3): { points: Float32Array; normals: Float32Array | null } {
  const out = new Float32Array(points.length), nout = normals ? new Float32Array(normals.length) : null
  const p = new Vector3(), n = new Vector3(), t = new Vector3(), b = new Vector3(), q = new Vector3(), r = new Vector3()
  for (let i = 0; i < points.length / 3; i++) {
    p.fromArray(points, i * 3)
    if (nout) {
      n.fromArray(normals!, i * 3)
      t.set(Math.abs(n.x) < 0.7 ? 1 : 0, Math.abs(n.x) < 0.7 ? 0 : 1, 0).cross(n).normalize()
      b.crossVectors(n, t)
      q.copy(p).addScaledVector(t, step)
      r.copy(p).addScaledVector(b, step)
      at(q, i)
      at(r, i)
      at(p, i)
      q.sub(p).cross(r.sub(p)).normalize()
      if (q.lengthSq() > 0.5) q.toArray(nout, i * 3)
      else n.toArray(nout, i * 3)
    } else at(p, i)
    p.toArray(out, i * 3)
  }
  return { points: out, normals: nout }
}

/** Finds a head's place from its eyes, or from its shape when it has none of its own. Points in the same space, y up, facing +z. */
export function placeHead(points: Float32Array, eyes: Vector3[] | null, headBone: { head: Vector3; tail: Vector3 }): HeadPlace | null {
  const lo = new Vector3(Infinity, Infinity, Infinity), hi = new Vector3(-Infinity, -Infinity, -Infinity), v = new Vector3()
  // The head is what lies above its bone's start.
  for (let i = 0; i < points.length; i += 3) {
    v.fromArray(points, i)
    if (v.y < headBone.head.y) continue
    lo.min(v)
    hi.max(v)
  }
  if (!(hi.x > lo.x)) return null
  let cm: number, x: number, y: number, z: number
  if (eyes && eyes.length >= 2) {
    const [a, b] = eyes
    cm = Math.hypot(a.x - b.x, a.y - b.y) / (EYE.x * 2)
    x = (a.x + b.x) / 2
    y = (a.y + b.y) / 2
    z = (a.z + b.z) / 2 - EYE.z * cm
  } else {
    // From the nose: the foremost point near the middle.
    x = (lo.x + hi.x) / 2
    cm = (hi.y - lo.y) / 22
    let tip = -1
    for (let i = 0; i < points.length; i += 3) if (points[i + 1] > headBone.head.y && Math.abs(points[i] - x) < cm * 1.5 && (tip < 0 || points[i + 2] > points[tip + 2])) tip = i
    if (tip < 0) return null
    y = points[tip + 1] + 3.8 * cm
    z = points[tip + 2] - 10.7 * cm
  }
  if (!(cm > 0)) return null
  let low = 1
  if (eyes && eyes.length >= 2) {
    let tip = -1
    for (let i = 0; i < points.length; i += 3) {
      const dy = (points[i + 1] - y) / cm
      if (dy > -6.2 && dy < -1.5 && Math.abs(points[i] - x) < cm && (tip < 0 || points[i + 2] > points[tip + 2])) tip = i
    }
    if (tip >= 0) low = Math.max(0.65, Math.min(1.5, (y - points[tip + 1]) / cm / 3.85))
  }
  return { x, y, z, cm, low }
}
