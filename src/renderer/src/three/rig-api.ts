// The rig_3d bridge call: make rigs (groups with bones), edit and pose their
// bones, auto-rig a character from its parts, bind (skin) objects with
// automatic weights, and attach objects to bones.

import { Box3, Matrix4, Vector3 } from 'three'
import { newId } from '../engine/geom'
import { addData, getData } from './data-store'
import { autoWeights, boneLength, boneOrder, poseValues, restMatrix, rigidWeights, WEIGHT_STRIDE, type Girth } from './rig'
import { BodyGrid, dabWeights, smoothRounds, smoothWeights, type WeightBrush } from './body-weights'
import { findFingers, rollToward } from './hand-fit'
import { bipedBones, bipedJoints, chainBones, type Box } from './rig-templates'
import type { SceneLayer } from './scene-layer'
import { allScenes, sceneEdit } from './state'
import type { BoneData, BoneIk, BonePose, GroupData, ObjectData, Vec3 } from './types'

const r2 = (n: number): number => Math.round(n * 100) / 100
const MAX_BONES = 200

type PointIn = [number, number] | [number, number, number] | { x?: number; y?: number; z?: number }

export interface BoneSpec {
  name?: string
  /** For updates: the bone's name or id. */
  bone?: string
  parent?: string | null
  head?: PointIn
  tail?: PointIn
  roll?: number
  deform?: boolean
  ik?: { target?: string; chain?: number; pole?: string | null; influence?: number; on?: boolean } | null
}

export interface PoseSpec {
  bone?: string
  rotation?: { x?: number; y?: number; z?: number }
  position?: { x?: number; y?: number; z?: number }
  scale?: number
}

export interface BindSpec {
  object?: string
  /** Only these bones (names or ids) move it. */
  bones?: string[]
  /** smooth (default) goes by the way through the body, near by the straight line only, rigid puts all of it on one bone. */
  mode?: 'smooth' | 'near' | 'rigid'
  /** Rounds of evening out over the surface after binding. Default: enough to spread about 1% of the body's size; 0 for none. */
  smooth?: number
}

export interface FingerSpec {
  /** Which hands: both by default. */
  side?: 'left' | 'right' | 'both'
  /** The meshes the hands are part of; by default what hangs on the hand bones. */
  objects?: string[]
  bind?: boolean
}

export interface WeightSpec {
  object?: string
  /** The bone painted on (not needed to smooth). */
  bone?: string
  mode?: WeightBrush
  /** Where: a ball around a point, canvas pixels. Without it, the whole object. */
  at?: PointIn
  radius?: number
  /** 0 to 1. */
  strength?: number
  /** set: the weight to give. */
  value?: number
  /** smooth: rounds. */
  times?: number
}

export interface AutoSpec {
  template?: 'biped' | 'chain'
  /** The parts the character is made of (they are bound too, unless bind is false). */
  objects?: string[]
  markers?: Record<string, PointIn>
  /** IK controls: 'legs' (the default: feet stay planted), 'all' (hands too) or 'none'. */
  ik?: 'legs' | 'all' | 'none' | boolean
  bind?: boolean
  /** biped: find the fingers in the hands' mesh and give them bones. */
  fingers?: boolean
  /** chain: the line to split into bones. */
  from?: PointIn
  to?: PointIn
  count?: number
  prefix?: string
}

export interface RigRequest {
  /** The rig (a group with bones) to change; leave out to make one. */
  id?: string
  name?: string
  /** Objects or groups to put inside a new rig. */
  objects?: string[]
  auto?: AutoSpec
  add?: BoneSpec[]
  update?: BoneSpec[]
  remove?: string[]
  pose?: PoseSpec[]
  reset_pose?: boolean
  fingers?: FingerSpec | boolean
  bind?: BindSpec[]
  weights?: WeightSpec[]
  unbind?: string[]
  attach?: { object?: string; bone?: string }[]
  show_bones?: boolean
}

function point(v: PointIn | undefined, where: string, base?: Vec3): Vec3 {
  if (v === undefined) {
    if (base) return { ...base }
    throw new Error(`${where} is required: [x, y] or [x, y, z] in canvas pixels.`)
  }
  const num = (n: unknown, k: string, d?: number): number => {
    if (n === undefined && d !== undefined) return d
    if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`${where}.${k} must be a number.`)
    return n
  }
  if (Array.isArray(v)) return { x: num(v[0], 'x'), y: num(v[1], 'y'), z: num(v[2], 'z', base?.z ?? 0) }
  return { x: num(v.x, 'x', base?.x), y: num(v.y, 'y', base?.y), z: num(v.z, 'z', base?.z ?? 0) }
}

export function findRig(id: string): { scene: SceneLayer; rig: GroupData } {
  for (const scene of allScenes()) {
    const g = scene.getGroup(id)
    if (g) return { scene, rig: g }
    const b = scene.getBone(id)
    if (b) return { scene, rig: b.rig }
  }
  throw new Error(`There is no rig or group "${id}". get_canvas_info lists groups_3d; rigs have bones.`)
}

/** The scene an object or group lives in. */
function sceneWith(id: string): SceneLayer {
  const s = allScenes().find((x) => x.hasNode(id))
  if (!s) throw new Error(`There is no 3D object or group "${id}".`)
  return s
}

function boneRef(bones: BoneData[], ref: string | undefined, where: string): BoneData {
  const s = String(ref ?? '').trim()
  const b = bones.find((x) => x.id === s) ?? bones.find((x) => x.name.toLowerCase() === s.toLowerCase())
  if (!b) throw new Error(`${where}: "${s}" is not a bone of this rig (${bones.map((x) => x.name).join(', ') || 'none yet'}).`)
  return b
}

/** A node id from a bone name of this rig, or any object, group or bone id. */
function nodeRef(scene: SceneLayer, bones: BoneData[], ref: string, where: string): string {
  const b = bones.find((x) => x.id === ref) ?? bones.find((x) => x.name.toLowerCase() === ref.toLowerCase())
  if (b) return b.id
  if (scene.hasNode(ref) || scene.getBone(ref)) return ref
  throw new Error(`${where}: "${ref}" is neither a bone of this rig nor an object or group on its layer.`)
}

function ikPatch(scene: SceneLayer, bones: BoneData[], spec: NonNullable<BoneSpec['ik']>, old: BoneIk | undefined, self: string, where: string): BoneIk {
  const target = spec.target !== undefined ? nodeRef(scene, bones, spec.target, `${where}.target`) : old?.target
  if (!target) throw new Error(`${where}.target is required: what the bone reaches for (a control bone's name, or an object id).`)
  if (target === self) throw new Error(`${where}: a bone can't reach for itself.`)
  const chain = spec.chain ?? old?.chain ?? 2
  if (!Number.isInteger(chain) || chain < 1 || chain > 16) throw new Error(`${where}.chain must be a whole number of bones, 1 to 16.`)
  const pole = spec.pole === null ? undefined : spec.pole !== undefined ? nodeRef(scene, bones, spec.pole, `${where}.pole`) : old?.pole
  const influence = spec.influence ?? old?.influence
  if (influence !== undefined && !(influence >= 0 && influence <= 1)) throw new Error(`${where}.influence goes from 0 to 1.`)
  return { target, chain, ...(pole ? { pole } : {}), ...(influence !== undefined ? { influence } : {}), ...((spec.on ?? old?.on) === false ? { on: false } : {}) }
}

function uniqueName(bones: BoneData[], name: string): string {
  let n = name.trim().slice(0, 60) || 'Bone'
  const taken = new Set(bones.map((b) => b.name.toLowerCase()))
  if (!taken.has(n.toLowerCase())) return n
  for (let i = 2; ; i++) if (!taken.has(`${n}.${String(i).padStart(3, '0')}`.toLowerCase())) return (n = `${n}.${String(i).padStart(3, '0')}`)
}

// ── Auto-rig ───────────────────────────────────────────────────────────────


/** The doc box of some objects and groups, from their scene boxes. */
function docBox(scene: SceneLayer, ids: string[]): Box {
  const { center, size } = scene.nodesBox(ids)
  return { x0: center.x - size.w / 2, x1: center.x + size.w / 2, y0: center.y - size.h / 2, y1: center.y + size.h / 2, z: center.z }
}

// ── Binding ────────────────────────────────────────────────────────────────

/** The body everything about to be bound makes together, with what the rig moves already. */
function bodyOf(scene: SceneLayer, rig: string, ids: string[]): BodyGrid | null {
  const all = [...new Set([...ids, ...scene.objects.filter((o) => o.skin?.rig === rig).map((o) => o.id)])]
  const parts = all.flatMap((id) => {
    const points = scene.skinPoints(id, rig)
    return points?.length ? [{ points, indices: scene.skinIndex(id) }] : []
  })
  return parts.length ? new BodyGrid(parts) : null
}

const girthCache = new WeakMap<BodyGrid, Map<number, Girth>>()

/** How thick the body is around some of a rig's bones (measured once for all that deform). */
function girthsOf(body: BodyGrid, bones: BoneData[], segs: ReturnType<SceneLayer['boneSegments']>, use: number[]): Girth[] {
  let all = girthCache.get(body)
  if (!all) {
    const deform = segs.map((_, i) => i).filter((i) => segs[i].deform)
    const g = body.girths(deform.map((i) => segs[i]))
    girthCache.set(body, (all = new Map(deform.map((i, k) => [i, g[k]]))))
    // Fingers and toes are part of the hand or foot they grow from: counted alike, each keeps its own skin.
    const at = new Map(segs.map((s, i) => [s.id, i]))
    const up = new Map(bones.map((b) => [b.id, b.parent]))
    for (const i of deform) {
      for (let p = up.get(segs[i].id), n = 0; p && n < 8; p = up.get(p), n++) {
        const k = at.get(p)
        if (k === undefined || !/hand|wrist|foot/i.test(segs[k].name)) continue
        const own = all.get(k)
        if (own) all.set(i, { side: own.side, head: own.side, tail: own.side })
      }
    }
    for (const i of deform) {
      const own = all.get(i)!
      if (/hand|wrist|foot/i.test(segs[i].name) && bones.some((b) => b.parent === segs[i].id && b.deform !== false)) all.set(i, { ...own, tail: own.side })
    }
  }
  return use.map((i) => all.get(i) ?? { side: 1, head: 1, tail: 1 })
}

/** The bones that at least one in a hundred of a part's points is nearest to. */
function nearestThrough(body: BodyGrid, bones: BoneData[], points: Float32Array, segs: ReturnType<SceneLayer['boneSegments']>, allowed: number[], near: number[]): number[] {
  const n = points.length / 3, step = Math.max(1, Math.floor(n / 3000))
  const some = new Float32Array(Math.ceil(n / step) * 3)
  for (let i = 0, k = 0; i < n; i += step, k++) some.set(points.subarray(i * 3, i * 3 + 3), k * 3)
  const w = autoWeights(some, segs, allowed, 4, body.detours(some, allowed.map((i) => segs[i])), girthsOf(body, bones, segs, allowed))
  const count = new Map<number, number>()
  for (let i = 0; i < w.length; i += WEIGHT_STRIDE) count.set(w[i], (count.get(w[i]) ?? 0) + 1)
  const least = (some.length / 3) * (near.length ? 0.01 : 0)
  return [...count].filter(([, c]) => c > least).map(([b]) => b)
}

/** Skins several objects to a rig, going by the body they make together. */
function bindAll(scene: SceneLayer, rig: string, specs: BindSpec[], where: (i: number) => string): Record<string, unknown>[] {
  for (const s of specs) if (s.object && scene.getObject(s.object) && scene.parentOf(s.object) !== rig && !scene.ancestors(s.object).includes(rig)) scene.setParent(s.object, rig)
  const wants = specs.some((s) => (s.mode ?? 'smooth') === 'smooth' && s.bones?.length !== 1)
  const body = wants ? bodyOf(scene, rig, specs.flatMap((s) => (s.object ? [s.object] : []))) : null
  return specs.map((s, i) => bindObject(scene, scene.getGroup(rig)!, s, where(i), body))
}

/** Skins parts to a rig by the body they make together, as the bind request does. */
export function bindParts(scene: SceneLayer, rig: string, specs: BindSpec[]): void {
  if (specs.length) bindAll(scene, rig, specs, (i) => `bind[${i}]`)
}

/** Skins an object to a rig with automatic (or one-bone) weights. */
function bindObject(scene: SceneLayer, rig: GroupData, spec: BindSpec, where: string, body: BodyGrid | null): { object: string; bones: string[]; points: number } {
  const id = String(spec.object ?? '')
  const o = scene.getObject(id)
  if (!o) throw new Error(`${where}.object: there is no 3D object "${id}" on the rig's layer.`)
  if (o.constraints?.some((c) => c.kind === 'child_of' && scene.getBone(c.target ?? ''))) {
    throw new Error(`${where}: "${o.name}" rides on a bone already (a child_of constraint); remove that before skinning it.`)
  }
  const bones = rig.bones ?? []
  if (!bones.length) throw new Error('The rig has no bones yet: add some first.')
  // In the rig, so moving the rig moves it.
  if (scene.parentOf(id) !== rig.id && !scene.ancestors(id).includes(rig.id)) scene.setParent(id, rig.id)
  const points = scene.skinPoints(id, rig.id)
  if (!points) throw new Error(`${where}: "${o.name}" isn't built yet.`)
  const segs = scene.boneSegments(rig.id)
  const use = spec.bones?.length ? spec.bones.map((b, i) => boneRef(bones, b, `${where}.bones[${i}]`).id) : null
  let allowed = segs.map((s, i) => ({ s, i })).filter(({ s }) => s.deform && (!use || use.includes(s.id))).map(({ i }) => i)
  if (!allowed.length) throw new Error(`${where}: none of those bones deform (control bones move nothing).`)
  if (!use) {
    // Only bones that reach the object's box (or the nearest one) move it.
    const box = new Box3()
    for (let i = 0; i < points.length; i += 3) box.expandByPoint(new Vector3(points[i], points[i + 1], points[i + 2]))
    box.expandByScalar(box.getSize(new Vector3()).length() * 0.03)
    // A bone moves a part when a good share of it runs through the part's box.
    const near = allowed.filter((i) => {
      const s = segs[i]
      let inside = 0
      for (let t = 0; t <= 1.0001; t += 0.125) if (box.containsPoint(s.head.clone().lerp(s.tail, t))) inside++
      return inside >= 3
    })
    // Trim that no bone runs through (a zip, a badge) goes with the bones nearest it through the body.
    const reached = body && spec.mode !== 'near' && spec.mode !== 'rigid' ? nearestThrough(body, bones, points, segs, allowed, near) : []
    if (reached.length) allowed = allowed.filter((i) => near.includes(i) || reached.includes(i))
    else if (near.length) allowed = near
    else {
      const c = box.getCenter(new Vector3())
      const dist = (i: number): number => segs[i].head.clone().lerp(segs[i].tail, 0.5).distanceTo(c)
      allowed = [allowed.reduce((a, b) => (dist(b) < dist(a) ? b : a))]
    }
  }
  let weights: Float32Array
  if (spec.mode === 'rigid') {
    // The bone nearest the object's middle carries all of it.
    const c = new Vector3()
    for (let i = 0; i < points.length; i += 3) c.add(new Vector3(points[i], points[i + 1], points[i + 2]))
    c.multiplyScalar(3 / Math.max(3, points.length))
    const one = allowed.reduce((a, b) => {
      const d = (i: number): number => {
        const s = segs[i]
        const ab = s.tail.clone().sub(s.head)
        const t = Math.max(0, Math.min(1, c.clone().sub(s.head).dot(ab) / Math.max(1e-9, ab.lengthSq())))
        return s.head.clone().add(ab.multiplyScalar(t)).distanceTo(c)
      }
      return d(b) < d(a) ? b : a
    })
    weights = rigidWeights(points.length / 3, one)
  } else {
    const bonesHere = allowed.map((i) => segs[i])
    const way = body && spec.mode !== 'near' && allowed.length > 1 ? body.detours(points, bonesHere) : undefined
    weights = autoWeights(points, segs, allowed, 4, way, way && girthsOf(body!, bones, segs, allowed))
    const rounds = spec.smooth ?? (way ? smoothRounds(points, scene.skinIndex(id), body!.size * 0.012) : 0)
    if (rounds > 0 && allowed.length > 1) weights = smoothWeights(weights, points, scene.skinIndex(id), Math.min(200, Math.round(rounds)))
  }
  const used = new Set<number>()
  for (let i = 0; i < weights.length; i += WEIGHT_STRIDE) for (let k = 0; k < 4; k++) if (weights[i + 4 + k] > 0) used.add(weights[i + k])
  scene.updateObject(id, { skin: { rig: rig.id, bones: segs.map((s) => s.id), weights: addData(weights), count: points.length / 3 } })
  return { object: id, bones: [...used].map((i) => segs[i].name), points: points.length / 3 }
}

// ── Fingers ────────────────────────────────────────────────────────────────

const HAND_BONE = /^(.*?)(?:[._ -]?)(l|r|left|right)$/i

/** The hand bones of a rig, by name, with the side each is on. */
function handBones(bones: BoneData[]): { bone: BoneData; side: 'L' | 'R' }[] {
  return bones.flatMap((bone) => {
    if (bone.deform === false || !/hand|wrist/i.test(bone.name)) return []
    const m = HAND_BONE.exec(bone.name)
    return m ? [{ bone, side: /^l/i.test(m[2]) ? ('L' as const) : ('R' as const) }] : []
  })
}

/** Gives the hands finger bones where their mesh has fingers. Returns what to bind again. */
function addFingers(scene: SceneLayer, rigId: string, bones: BoneData[], spec: FingerSpec, notes: string[]): string[] {
  const hands = handBones(bones)
  if (!hands.length) throw new Error('fingers: this rig has no hand bones (hand.L, hand.R): add them first, or auto-rig a biped.')
  const segs = new Map(scene.boneSegments(rigId).map((s) => [s.id, s]))
  const skinned = scene.objects.filter((o) => o.skin?.rig === rigId).map((o) => o.id)
  const pool = spec.objects?.length ? spec.objects : skinned.length ? skinned : scene.descendants(rigId).filter((x) => scene.getObject(x))
  for (const [i, id] of (spec.objects ?? []).entries()) if (!scene.getObject(id)) throw new Error(`fingers.objects[${i}]: there is no 3D object "${id}" on the rig's layer.`)
  const touched = new Set<string>()
  for (const { bone, side } of hands) {
    if (spec.side && spec.side !== 'both' && spec.side !== (side === 'L' ? 'left' : 'right')) continue
    if (bones.some((b) => b.parent === bone.id && /thumb|index|middle|ring|pinky/i.test(b.name))) {
      notes.push(`${bone.name} has fingers already`)
      continue
    }
    const seg = segs.get(bone.id)!
    const others = hands.filter((h) => h.side !== side).map((h) => segs.get(h.bone.id)!.head)
    // The mesh with the most fingers: gloves and sleeves reach the hand too.
    let best: { id: string; fingers: ReturnType<typeof findFingers> } | null = null
    for (const id of pool) {
      const points = scene.skinPoints(id, rigId)
      const fingers = points ? findFingers(points, scene.skinIndex(id), seg.head, seg.tail, others) : []
      if (fingers.length > (best?.fingers.length ?? 0)) best = { id, fingers }
    }
    if (!best) {
      notes.push(`no fingers found in the mesh at ${bone.name}: add their bones by hand`)
      continue
    }
    touched.add(best.id)
    const to = (x: number, y: number, z: number): Vector3 => scene.docToWorld(x, y, z)
    const frame = (head: Vector3, tail: Vector3): { x: Vector3; z: Vector3 } => {
      const m: Matrix4 = restMatrix({ id: '', name: '', head: scene.worldToDocPoint(head), tail: scene.worldToDocPoint(tail) }, to)
      return { x: new Vector3().setFromMatrixColumn(m, 0), z: new Vector3().setFromMatrixColumn(m, 2) }
    }
    for (const f of best.fingers) {
      let parent = bone.id
      for (let k = 0; k < 3; k++) {
        const [a, b] = [f.joints[k], f.joints[k + 1]]
        const made: BoneData = {
          id: newId('bone'), name: uniqueName(bones, `${f.name}_0${k + 1}.${side}`), parent,
          head: scene.worldToDocPoint(a), tail: scene.worldToDocPoint(b), roll: r2(rollToward(a, b, f.palm, frame))
        }
        bones.push(made)
        parent = made.id
      }
    }
    // The hand ends where the middle finger's knuckle is.
    const middle = best.fingers.find((f) => f.name === 'middle')
    if (middle) bone.tail = scene.worldToDocPoint(middle.joints[0])
    notes.push(`${bone.name}: ${best.fingers.map((f) => f.name).join(', ')}`)
  }
  return [...touched]
}

// ── Weight painting ────────────────────────────────────────────────────────

/** One weight edit from the bridge: a ball around a point, or the whole object. */
function paintWeights(scene: SceneLayer, rigId: string, bones: BoneData[], s: WeightSpec, where: string): Record<string, unknown> {
  const id = String(s.object ?? '')
  const o = scene.getObject(id)
  if (!o?.skin || o.skin.rig !== rigId) throw new Error(`${where}.object: "${id}" isn't skinned to this rig: bind it first.`)
  const mode = s.mode ?? 'add'
  if (!['add', 'subtract', 'smooth', 'set'].includes(mode)) throw new Error(`${where}.mode is add, subtract, set or smooth.`)
  const old = getData(o.skin.weights) as Float32Array | undefined
  const points = scene.skinPoints(id, rigId)
  if (!old || !points || old.length !== (points.length / 3) * WEIGHT_STRIDE) throw new Error(`${where}: "${o.name}" changed since it was bound: bind it again.`)
  const n = points.length / 3
  const strength = s.strength ?? 1
  if (!(strength >= 0 && strength <= 1)) throw new Error(`${where}.strength goes from 0 to 1.`)
  const amount = new Float32Array(n)
  let hit = 0
  if (s.at !== undefined) {
    const d = point(s.at, `${where}.at`)
    const c = scene.docToWorld(d.x, d.y, d.z)
    const r = s.radius ?? 40
    if (!(r > 0)) throw new Error(`${where}.radius must be above 0.`)
    for (let i = 0; i < n; i++) {
      const t = Math.hypot(points[i * 3] - c.x, points[i * 3 + 1] - c.y, points[i * 3 + 2] - c.z) / r
      if (t >= 1) continue
      amount[i] = strength * (1 - t * t) ** 2
      hit++
    }
    if (!hit) throw new Error(`${where}: no point of "${o.name}" is within ${r} px of there.`)
  } else {
    amount.fill(strength)
    hit = n
  }
  let weights = Float32Array.from(old)
  let list = o.skin.bones
  if (mode === 'smooth') weights = smoothWeights(weights, points, scene.skinIndex(id), Math.max(1, Math.min(50, Math.round(s.times ?? 5))), amount) as Float32Array<ArrayBuffer>
  else {
    const b = boneRef(bones, s.bone, `${where}.bone`)
    if (b.deform === false) throw new Error(`${where}: ${b.name} is a control and moves nothing.`)
    let k = list.indexOf(b.id)
    if (k < 0) {
      list = [...list, b.id]
      k = list.length - 1
    }
    dabWeights(weights, k, amount, mode, s.value ?? 1)
  }
  scene.updateObject(id, { skin: { ...o.skin, bones: list, weights: addData(weights) } })
  return { object: id, mode, points: hit }
}

// ── The call ───────────────────────────────────────────────────────────────

export function rigOut(scene: SceneLayer, rig: GroupData): Record<string, unknown> {
  const bones = boneOrder(rig.bones ?? [])
  const skinned = scene.objects.filter((o) => o.skin?.rig === rig.id).map((o) => o.id)
  const attached = scene.objects.filter((o) => o.constraints?.some((c) => c.kind === 'child_of' && bones.some((b) => b.id === c.target))).map((o) => o.id)
  return {
    id: rig.id,
    layerId: scene.layer.id,
    name: rig.name,
    bones: bones.map((b) => {
      const j = scene.boneJoints(b.id)
      const p = poseValues(b.pose)
      const posed = p.rotation_x || p.rotation_y || p.rotation_z || p.x || p.y || p.z || p.scale !== 1
      return {
        id: b.id,
        name: b.name,
        ...(b.parent ? { parent: bones.find((x) => x.id === b.parent)?.name ?? b.parent } : {}),
        head: [r2(b.head.x), r2(b.head.y), r2(b.head.z)],
        tail: [r2(b.tail.x), r2(b.tail.y), r2(b.tail.z)],
        length: r2(boneLength(b)),
        ...(b.roll ? { roll: b.roll } : {}),
        ...(b.deform === false ? { deform: false } : {}),
        ...(posed ? { pose: { rotation: { x: p.rotation_x, y: p.rotation_y, z: p.rotation_z }, position: { x: p.x, y: p.y, z: p.z }, scale: p.scale } } : {}),
        ...(b.ik ? { ik: { target: bones.find((x) => x.id === b.ik!.target)?.name ?? b.ik.target, chain: b.ik.chain, ...(b.ik.pole ? { pole: bones.find((x) => x.id === b.ik!.pole)?.name ?? b.ik.pole } : {}), ...(b.ik.influence !== undefined ? { influence: b.ik.influence } : {}), ...(b.ik.on === false ? { on: false } : {}) } } : {}),
        // Where the posed joints show on the canvas now.
        ...(j ? { now: { head: [r2(j.head.x), r2(j.head.y)], tail: [r2(j.tail.x), r2(j.tail.y)] } } : {})
      }
    }),
    ...(skinned.length ? { skinned } : {}),
    ...(attached.length ? { attached } : {}),
    ...(rig.showBones === false ? { show_bones: false } : {})
  }
}

export function rigCall(req: RigRequest): Record<string, unknown> {
  let scene: SceneLayer
  let rigId: string
  const notes: string[] = []
  if (req.id) {
    const f = findRig(req.id)
    scene = f.scene
    rigId = f.rig.id
  } else {
    // A new rig: its parts' layer, or the active 3D layer.
    const first = req.objects?.[0] ?? req.auto?.objects?.[0]
    if (first) scene = sceneWith(first)
    else {
      const s = allScenes()
      if (!s.length) throw new Error('There is no 3D layer: add a 3D object first, or give objects to rig.')
      scene = s[0]
    }
    rigId = ''
  }
  const label = req.id ? `Rig ${scene.getGroup(rigId)?.name.toLowerCase() ?? ''}` : 'Make a rig'
  const bound: Record<string, unknown>[] = [], painted: Record<string, unknown>[] = []
  sceneEdit(scene, label.trim(), () => {
    if (!rigId) {
      const parts = [...new Set([...(req.objects ?? []), ...(req.auto?.objects ?? [])])]
      for (const p of parts) if (!scene.hasNode(p)) throw new Error(`objects: there is no 3D object or group "${p}" on that layer.`)
      const name = (req.name?.trim() || 'Rig').slice(0, 80)
      if (parts.length) {
        const g = scene.makeGroup(parts, name)
        rigId = g.id
      } else {
        rigId = newId('grp')
        const c = { x: scene.width / 2, y: scene.height / 2, z: 0 }
        scene.addGroup({ id: rigId, name, position: { ...c }, pivot: { ...c }, rotation: { x: 0, y: 0, z: 0 }, scale: 1 })
      }
    } else if (req.name?.trim()) scene.updateGroup(rigId, { name: req.name.trim().slice(0, 80) })
    let bones = (scene.getGroup(rigId)!.bones ?? []).map((b) => ({ ...b }))
    const commit = (): void => scene.updateGroup(rigId, { bones: bones.length ? bones : undefined })

    if (req.auto) {
      const a = req.auto
      const template = a.template ?? 'biped'
      if (template === 'biped') {
        const ids = a.objects?.length ? a.objects : scene.childrenOf(rigId).objects.map((o) => o.id).concat(scene.childrenOf(rigId).groups.map((g) => g.id))
        if (!ids.length && !a.markers) throw new Error('auto: give the objects the character is made of, or markers for its joints.')
        const box = ids.length ? docBox(scene, ids) : { x0: 0, y0: 0, x1: scene.width, y1: scene.height, z: 0 }
        const markers: Record<string, Vec3> = {}
        for (const [k, v] of Object.entries(a.markers ?? {})) markers[k] = point(v, `auto.markers.${k}`, { x: 0, y: 0, z: box.z })
        const ik = a.ik === undefined ? 'legs' : a.ik === true ? 'all' : a.ik === false ? 'none' : a.ik
        if (!['legs', 'all', 'none'].includes(ik)) throw new Error('auto.ik is legs, all or none.')
        const made = bipedBones(bipedJoints(box, markers), ik)
        for (const b of made) b.name = uniqueName(bones, b.name)
        bones.push(...made)
        commit()
        notes.push(`made ${made.length} bones (biped${ik === 'all' ? ', IK hands and feet' : ik === 'legs' ? ', IK feet' : ''})`)
        if (a.bind !== false && ids.length) {
          const targets = ids.flatMap((id) => (scene.getObject(id) ? [id] : scene.descendants(id).filter((x) => scene.getObject(x))))
          if (a.fingers) {
            addFingers(scene, rigId, bones, { objects: targets }, notes)
            commit()
          }
          bound.push(...bindAll(scene, rigId, targets.map((object) => ({ object })), () => 'auto'))
        }
      } else if (template === 'chain') {
        const from = point(a.from, 'auto.from')
        const to = point(a.to, 'auto.to', { ...from })
        const count = a.count ?? 4
        if (!Number.isInteger(count) || count < 1 || count > 64) throw new Error('auto.count must be 1 to 64 bones.')
        const made = chainBones(from, to, count, (a.prefix?.trim() || 'chain').slice(0, 40))
        for (const b of made) b.name = uniqueName(bones, b.name)
        bones.push(...made)
        commit()
        notes.push(`made a chain of ${count} bones`)
        if (a.bind !== false) bound.push(...bindAll(scene, rigId, (a.objects ?? []).map((object) => ({ object, bones: made.map((b) => b.id) })), () => 'auto'))
      } else throw new Error('auto.template is biped or chain.')
    }

    ;(req.add ?? []).forEach((s, i) => {
      const where = `add[${i}]`
      const parent = s.parent ? boneRef(bones, s.parent, `${where}.parent`) : undefined
      const head = point(s.head ?? (parent ? [parent.tail.x, parent.tail.y, parent.tail.z] : undefined), `${where}.head`)
      const tail = point(s.tail, `${where}.tail`, undefined)
      if (Math.hypot(tail.x - head.x, tail.y - head.y, tail.z - head.z) < 0.5) throw new Error(`${where}: head and tail must be apart (at least half a pixel).`)
      const b: BoneData = { id: newId('bone'), name: uniqueName(bones, s.name ?? `Bone ${bones.length + 1}`), head, tail, ...(parent ? { parent: parent.id } : {}), ...(s.roll ? { roll: s.roll } : {}), ...(s.deform === false ? { deform: false } : {}) }
      bones.push(b)
      if (bones.length > MAX_BONES) throw new Error(`At most ${MAX_BONES} bones in a rig.`)
    })
    // IK targets can name bones added in this same call.
    ;(req.add ?? []).forEach((s, i) => {
      if (!s.ik) return
      const b = bones[bones.length - (req.add!.length - i)]
      b.ik = ikPatch(scene, bones, s.ik, undefined, b.id, `add[${i}].ik`)
    })
    ;(req.update ?? []).forEach((s, i) => {
      const where = `update[${i}]`
      const b = boneRef(bones, s.bone ?? s.name, `${where}.bone`)
      if (s.bone && s.name && s.name !== b.name) b.name = uniqueName(bones.filter((x) => x !== b), s.name)
      if (s.parent !== undefined) {
        if (s.parent === null) delete b.parent
        else {
          const p = boneRef(bones, s.parent, `${where}.parent`)
          if (p.id === b.id) throw new Error(`${where}: a bone can't hang from itself.`)
          b.parent = p.id
        }
      }
      if (s.head !== undefined) b.head = point(s.head, `${where}.head`, b.head)
      if (s.tail !== undefined) b.tail = point(s.tail, `${where}.tail`, b.tail)
      if (s.roll !== undefined) b.roll = s.roll
      if (s.deform !== undefined) b.deform = s.deform ? undefined : false
      if (s.ik === null) delete b.ik
      else if (s.ik) b.ik = ikPatch(scene, bones, s.ik, b.ik, b.id, `${where}.ik`)
    })
    for (const [i, ref] of (req.remove ?? []).entries()) {
      const b = boneRef(bones, ref, `remove[${i}]`)
      // Its children hang from its parent instead.
      for (const c of bones) if (c.parent === b.id) c.parent = b.parent
      bones = bones.filter((x) => x !== b)
      for (const c of bones) if (c.ik && (c.ik.target === b.id || c.ik.pole === b.id)) delete c.ik
    }
    if (req.reset_pose) for (const b of bones) delete b.pose
    ;(req.pose ?? []).forEach((s, i) => {
      const where = `pose[${i}]`
      const b = boneRef(bones, s.bone, `${where}.bone`)
      const p: BonePose = { ...(b.pose ?? {}) }
      const vec = (v: { x?: number; y?: number; z?: number }, old: Vec3 | undefined, k: string): Vec3 => {
        for (const c of ['x', 'y', 'z'] as const) if (v[c] !== undefined && !Number.isFinite(v[c])) throw new Error(`${where}.${k}.${c} must be a number.`)
        return { x: v.x ?? old?.x ?? 0, y: v.y ?? old?.y ?? 0, z: v.z ?? old?.z ?? 0 }
      }
      if (s.rotation) p.rotation = vec(s.rotation, p.rotation, 'rotation')
      if (s.position) p.position = vec(s.position, p.position, 'position')
      if (s.scale !== undefined) {
        if (!(s.scale > 0)) throw new Error(`${where}.scale must be above 0.`)
        p.scale = s.scale
      }
      b.pose = p
    })
    commit()
    if (req.show_bones !== undefined) scene.updateGroup(rigId, { showBones: req.show_bones ? undefined : false })

    ;(req.unbind ?? []).forEach((id, i) => {
      const o = scene.getObject(id)
      if (!o?.skin || o.skin.rig !== rigId) throw new Error(`unbind[${i}]: "${id}" isn't skinned to this rig.`)
      scene.updateObject(id, { skin: undefined })
    })
    if (req.fingers) {
      const spec = req.fingers === true ? {} : req.fingers
      const again = addFingers(scene, rigId, bones, spec, notes)
      commit()
      // The hands bend with their new bones; what this call binds anyway is left to it.
      if (spec.bind !== false) {
        const later = new Set((req.bind ?? []).map((b) => b.object))
        bound.push(...bindAll(scene, rigId, again.filter((x) => !later.has(x)).map((object) => ({ object })), () => 'fingers'))
      }
    }
    if (req.bind?.length) bound.push(...bindAll(scene, rigId, req.bind, (i) => `bind[${i}]`))
    ;(req.weights ?? []).forEach((s, i) => painted.push(paintWeights(scene, rigId, bones, s, `weights[${i}]`)))
    ;(req.attach ?? []).forEach((s, i) => {
      const where = `attach[${i}]`
      const id = String(s.object ?? '')
      const o: ObjectData | GroupData | undefined = scene.getObject(id) ?? scene.getGroup(id)
      if (!o) throw new Error(`${where}.object: there is no 3D object or group "${id}" on the rig's layer.`)
      if ((o as ObjectData).skin) throw new Error(`${where}: "${o.name}" is skinned to the rig; unbind it first.`)
      const b = boneRef(bones, s.bone, `${where}.bone`)
      const list = (o.constraints ?? []).filter((c) => !(c.kind === 'child_of' && scene.getBone(c.target ?? '')))
      list.push({ id: newId('con'), kind: 'child_of', target: b.id, rest: scene.constraintRest(b.id) })
      if (scene.getObject(id)) scene.updateObject(id, { constraints: list })
      else scene.updateGroup(id, { constraints: list })
    })
  })
  scene.render()
  const rig = scene.getGroup(rigId)!
  return { ...rigOut(scene, rig), ...(bound.length ? { bound } : {}), ...(painted.length ? { painted } : {}), ...(notes.length ? { notes } : {}) }
}

/** Every rig on every 3D layer. */
export function listRigs(): Record<string, unknown>[] {
  return allScenes().flatMap((scene) => scene.groups.filter((g) => g.bones?.length).map((g) => rigOut(scene, g)))
}

export type { BoneIk }
