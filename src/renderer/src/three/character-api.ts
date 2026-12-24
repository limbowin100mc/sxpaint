// Characters: a rigged model whose build, face, hair and clothes can be
// changed. Sliders move every part of the rig and its bones through one map
// (character-shape.ts), so clothes, hair and skeleton keep fitting each
// other. New hair and clothes are made for the character with its sliders at
// zero and then go through the same map.

import { Euler, Matrix3, Matrix4, Vector3 } from 'three'
import { newId } from '../engine/geom'
import { addData, getData } from './data-store'
import { BUILD_SLIDERS, boneRole, CharacterShape, EYE, FACE_SLIDERS, mapPoints, placeHead, pointWeights, type BoneRole, type HeadPlace, type ShapeBone, type ShapeSetup } from './character-shape'
import { GARMENTS, garmentPlace, Mannequin, type Frame, type GarmentKind, type GarmentLook } from './garment'
import { BEARD_STYLES, BROW_STYLES, growHair, HAIR_STYLES, SkinField, type HairLook, type HairMesh, type HairPart } from './hair-grow'
import { addMesh, dropMesh, getMesh, meshTexture, type MeshAsset } from './mesh-store'
import { bindParts, findRig } from './rig-api'
import { rigidWeights, WEIGHT_STRIDE } from './rig'
import type { SceneLayer } from './scene-layer'
import { allScenes, sceneEdit } from './state'
import type { CharacterData, Finish, GroupData, MaterialData, ObjectData, Vec3 } from './types'

export interface HairSpec extends HairLook {
  style: string
  color?: string
}

export interface GarmentSpec extends GarmentLook {
  kind: string
  name?: string
  color?: string
  finish?: Finish
  /** Hide what the character wears there now. Default true. */
  replace?: boolean
}

export interface CharacterRequest {
  /** The rig; not needed when there is only one. */
  id?: string
  build?: Record<string, number | null>
  face?: Record<string, number | null>
  /** Puts every slider back to 0 first. */
  reset?: boolean
  hair?: HairSpec | null
  beard?: HairSpec | null
  brows?: HairSpec | null
  clothes?: GarmentSpec[]
  /** Colour laid over the skin's own (white leaves it). */
  skin_tint?: string
  /** The middles of the two eyes, canvas pixels, for a head without eyeball objects of its own. */
  eyes?: [number, number][]
  /** The object hair grows on. Default: the part the head bone moves most of. */
  head?: string
}

type Shape = { setup: ShapeSetup; shape: CharacterShape }

/** The points of a part before any slider, by the mesh made from them: going back through the map each time would wear them away. */
const bases = new Map<string, { points: Float32Array; normals: Float32Array }>()
const BASES = 64

const HAIRY = /hair|brow|lash|beard|mustache|moustache/i
const EYES = /\beyes?\b|eyeball/i
const ROLE_UP = new Set<BoneRole>(['spine', 'chest', 'neck', 'shoulder', 'arm'])

function toShapeBones(scene: SceneLayer, rig: GroupData, base: Map<string, { head: Vec3; tail: Vec3 }>): ShapeBone[] {
  return (rig.bones ?? []).map((b) => {
    const at = base.get(b.id) ?? b
    return {
      id: b.id, name: b.name, parent: b.parent, deform: b.deform !== false, ikTarget: b.ik?.target, ikPole: b.ik?.pole,
      head: scene.docToWorld(at.head.x, at.head.y, at.head.z), tail: scene.docToWorld(at.tail.x, at.tail.y, at.tail.z)
    }
  })
}

const headOf = (scene: SceneLayer, d: CharacterData): HeadPlace | null => {
  if (!d.head) return null
  const p = scene.docToWorld(d.head.at.x, d.head.at.y, d.head.at.z)
  return { x: p.x, y: p.y, z: p.z, cm: d.head.cm, low: d.head.low }
}

function shapeOf(scene: SceneLayer, rig: GroupData, d: CharacterData): Shape {
  const setup: ShapeSetup = {
    bones: toShapeBones(scene, rig, new Map(d.bones.map((b) => [b.id, b]))),
    head: headOf(scene, d),
    ground: scene.docToWorld(d.ground.x, d.ground.y, d.ground.z).y
  }
  return { setup, shape: new CharacterShape(setup, d.build, d.face) }
}

/** The rig's objects, shown or not. */
function partsOf(scene: SceneLayer, rig: string): ObjectData[] {
  return scene.descendants(rig).map((id) => scene.getObject(id)).filter((o): o is ObjectData => !!o)
}

/** The bone a part rides on, when it has no weights of its own. */
function carrier(scene: SceneLayer, rig: GroupData, o: ObjectData): string {
  const ride = o.constraints?.find((c) => c.kind === 'child_of' && rig.bones?.some((b) => b.id === c.target))
  if (ride?.target) return ride.target
  const box = scene.nodesBox([o.id]).center, c = scene.docToWorld(box.x, box.y, box.z)
  let best = '', far = Infinity
  for (const s of scene.boneSegments(rig.id)) {
    if (!s.deform) continue
    const d = s.head.clone().lerp(s.tail, 0.5).distanceTo(c)
    if (d < far) {
      far = d
      best = s.id
    }
  }
  return best
}

type Weigher = (i: number, ids: string[], w: number[]) => void

function weigher(scene: SceneLayer, rig: GroupData, o: ObjectData): Weigher {
  const weights = o.skin?.rig === rig.id ? getData(o.skin.weights) : undefined
  if (o.skin && weights) {
    const bones = o.skin.bones
    return (i, ids, w) => pointWeights(bones, weights, i, ids, w)
  }
  const bone = carrier(scene, rig, o)
  return (_i, ids, w) => {
    ids[0] = bone
    w[0] = 1
    ids.length = w.length = 1
  }
}

/** How much of a part each kind of bone moves, 0 to 1 in all. */
function shares(rig: GroupData, o: ObjectData): Map<BoneRole, number> {
  const out = new Map<BoneRole, number>()
  const weights = o.skin?.rig === rig.id ? getData(o.skin.weights) : undefined
  if (!o.skin || !weights) return out
  const role = o.skin.bones.map((id) => boneRole(rig.bones!.find((b) => b.id === id)?.name ?? ''))
  let sum = 0
  for (let i = 0; i < weights.length; i += WEIGHT_STRIDE * 7) for (let k = 0; k < 4; k++) {
    const v = weights[i + 4 + k]
    if (!(v > 0)) continue
    const r = role[weights[i + k]] ?? 'none'
    out.set(r, (out.get(r) ?? 0) + v)
    sum += v
  }
  for (const [k, v] of out) out.set(k, v / sum)
  return out
}
const share = (m: Map<BoneRole, number>, ...roles: BoneRole[]): number => roles.reduce((s, r) => s + (m.get(r) ?? 0), 0)

/** Writes a part's points (in the rig's space) back into it: a new mesh, fitted to its box again. */
function writePoints(scene: SceneLayer, rig: string, o: ObjectData, points: Float32Array, normals: Float32Array): string | null {
  const asset = getMesh(o.mesh ?? ''), T = scene.skinMatrix(o.id, rig)
  if (!asset || !T) return null
  const back = T.clone().invert(), nm = new Matrix3().setFromMatrix4(T).transpose()
  const lo = new Vector3(Infinity, Infinity, Infinity), hi = new Vector3(-Infinity, -Infinity, -Infinity), v = new Vector3()
  const p = new Float32Array(points.length), n = new Float32Array(points.length)
  for (let i = 0; i < points.length; i += 3) {
    v.fromArray(points, i).applyMatrix4(back)
    lo.min(v)
    hi.max(v)
    v.toArray(p, i)
    v.fromArray(normals, i).applyMatrix3(nm).normalize().toArray(n, i)
  }
  const s = hi.clone().sub(lo).max(new Vector3(1e-6, 1e-6, 1e-6)), c = lo.clone().add(hi).multiplyScalar(0.5)
  for (let i = 0; i < p.length; i += 3) {
    p[i] = (p[i] - c.x) / s.x
    p[i + 1] = (p[i + 1] - c.y) / s.y
    p[i + 2] = (p[i + 2] - c.z) / s.z
    // Normals live in the stretched box, so they stretch the other way.
    v.set(n[i] * s.x, n[i + 1] * s.y, n[i + 2] * s.z).normalize().toArray(n, i)
  }
  const { poly: _poly, ...rest } = asset
  const mesh = addMesh({ ...rest, positions: p, normals: n })
  const size = { w: o.size.w * s.x, h: o.size.h * s.y, d: o.size.d * s.z }
  const move = new Vector3(c.x * o.size.w, c.y * o.size.h, c.z * o.size.d).applyEuler(new Euler(o.rotation.x, o.rotation.y, o.rotation.z))
  scene.updateObject(o.id, {
    mesh, size, position: { x: o.position.x + move.x, y: o.position.y - move.y, z: o.position.z + move.z },
    ...(o.multires ? { multires: undefined } : {})
  })
  return mesh
}

/** A part's points and normals in the rig's space, as its mesh has them. Null when the mesh isn't drawn as it is (modifiers, other shapes). */
function readPoints(scene: SceneLayer, rig: string, o: ObjectData): { points: Float32Array; normals: Float32Array } | null {
  const asset = o.shape === 'mesh' && !o.modifiers?.some((m) => m.enabled !== false) ? getMesh(o.mesh ?? '') : undefined
  const points = scene.skinPoints(o.id, rig), T = scene.skinMatrix(o.id, rig)
  if (!asset || !points || !T || asset.positions.length !== points.length) return null
  const m = new Matrix3().getNormalMatrix(T), normals = new Float32Array(points.length), v = new Vector3()
  for (let i = 0; i < normals.length; i += 3) v.fromArray(asset.normals, i).applyMatrix3(m).normalize().toArray(normals, i)
  return { points, normals }
}

/**
 * Sets a character's sliders: every part and bone goes back to where it was
 * before the old values, then through the new ones. `passing` collects meshes
 * only a drag in progress uses, so the next step can drop them.
 */
export function setSliders(scene: SceneLayer, rigId: string, build: Record<string, number>, face: Record<string, number>, passing?: Set<string>): void {
  const rig0 = scene.getGroup(rigId)!
  const d = rig0.character ?? measure(scene, rig0)
  const same = (a: Record<string, number>, b: Record<string, number>): boolean => [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => (a[k] ?? 0) === (b[k] ?? 0))
  const clean = (v: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(v).filter(([, x]) => x))
  const next: CharacterData = { ...d, build: clean(build), face: clean(face) }
  const sameBuild = same(d.build, next.build)
  if (sameBuild && same(d.face, next.face)) {
    if (!rig0.character) scene.updateGroup(rigId, { character: next })
    return
  }
  // Read and write at rest: the pose and what hangs on it come back after.
  const poses = new Map((rig0.bones ?? []).filter((b) => b.pose).map((b) => [b.id, b.pose!]))
  if (poses.size) scene.updateGroup(rigId, { bones: rig0.bones!.map((b) => ({ ...b, pose: undefined })) })
  const rig = scene.getGroup(rigId)!
  // Bones added since the sliders moved belong where they would have been before.
  const old = shapeOf(scene, rig, d)
  const known = new Map(d.bones.map((b) => [b.id, b]))
  next.bones = (rig.bones ?? []).map((b) => {
    const was = known.get(b.id), at = old.shape.joints.get(b.id)
    const head = scene.docToWorld(b.head.x, b.head.y, b.head.z), tail = scene.docToWorld(b.tail.x, b.tail.y, b.tail.z)
    const near = 1e-2 + head.distanceTo(tail) * 1e-3
    if (was && at && at.head.distanceTo(head) < near && at.tail.distanceTo(tail) < near) return was
    const by = was ? b.id : nearestKnown(rig, b.parent, known)
    if (!by) return { id: b.id, head: { ...b.head }, tail: { ...b.tail } }
    return { id: b.id, head: scene.worldToDocPoint(old.shape.back(head, [by], [1])), tail: scene.worldToDocPoint(old.shape.back(tail, [by], [1])) }
  })
  const now = shapeOf(scene, rig, next)
  const step = (now.setup.head?.cm ?? 1) * 0.02
  const chin = now.setup.head ? Math.min(old.shape.joints.get(headBone(rig)?.id ?? '')?.head.y ?? Infinity, now.setup.head.y) - 18 * now.setup.head.cm : Infinity
  const ids: string[] = [], w: number[] = []
  for (const o of partsOf(scene, rigId)) {
    const read = readPoints(scene, rigId, o)
    const weigh = weigher(scene, rig, o)
    if (!read) {
      moveWhole(scene, rigId, o, carrier(scene, rig, o), old.shape, now.shape)
      continue
    }
    if (sameBuild) {
      // Only the face changed: parts that don't reach it stay as they are.
      let top = -Infinity
      for (let i = 1; i < read.points.length; i += 3) if (read.points[i] > top) top = read.points[i]
      if (top < chin) continue
    }
    const key = `${o.id}/${o.mesh}`
    let base = bases.get(key)
    if (!base || base.points.length !== read.points.length) {
      const back = mapPoints(read.points, read.normals, step, (p, i) => {
        weigh(i, ids, w)
        return old.shape.back(p, ids, w)
      })
      base = { points: back.points, normals: back.normals! }
    }
    const out = mapPoints(base.points, base.normals, step, (p, i) => {
      weigh(i, ids, w)
      return now.shape.forward(p, ids, w)
    })
    const keys = o.shapeKeys?.map((k) => {
      const m = getMesh(k.mesh)
      return m && m.positions.length === read.points.length ? { k, m } : null
    })
    const T = scene.skinMatrix(o.id, rigId)!
    const made = writePoints(scene, rigId, o, out.points, out.normals!)
    if (!made) continue
    bases.delete(key)
    bases.set(`${o.id}/${made}`, base)
    while (bases.size > BASES) bases.delete(bases.keys().next().value!)
    if (keys?.some(Boolean)) {
      const box = new Matrix4().copy(scene.skinMatrix(o.id, rigId)!).invert(), v = new Vector3()
      scene.updateObject(o.id, {
        shapeKeys: o.shapeKeys!.map((k, j) => {
          const m = keys[j]?.m
          if (!m) return k
          const p = new Float32Array(m.positions.length)
          for (let i = 0; i < p.length; i += 3) {
            weigh(i / 3, ids, w)
            now.shape.forward(old.shape.back(v.fromArray(m.positions, i).applyMatrix4(T), ids, w), ids, w).applyMatrix4(box).toArray(p, i)
          }
          return { ...k, mesh: addMesh({ ...m, positions: p }) }
        })
      })
    }
    if (passing) {
      if (o.mesh && passing.delete(o.mesh)) dropMesh(o.mesh)
      passing.add(made)
    }
  }
  const joints = now.shape.joints
  scene.updateGroup(rigId, {
    character: next,
    bones: rig.bones!.map((b) => {
      const j = joints.get(b.id)
      return j ? { ...b, head: scene.worldToDocPoint(j.head), tail: scene.worldToDocPoint(j.tail) } : b
    })
  })
  // What rides on a bone rides from where the bone rests now.
  for (const o of partsOf(scene, rigId)) {
    if (!o.constraints?.some((c) => c.kind === 'child_of' && joints.has(c.target ?? ''))) continue
    scene.updateObject(o.id, { constraints: o.constraints.map((c) => (c.kind === 'child_of' && joints.has(c.target ?? '') ? { ...c, rest: scene.constraintRest(c.target!) } : c)) })
  }
  if (poses.size) scene.updateGroup(rigId, { bones: scene.getGroup(rigId)!.bones!.map((b) => (poses.has(b.id) ? { ...b, pose: poses.get(b.id) } : b)) })
}

function nearestKnown(rig: GroupData, id: string | undefined, known: Map<string, unknown>): string | null {
  for (let n = 0; id && n < 64; n++) {
    if (known.has(id)) return id
    id = rig.bones?.find((b) => b.id === id)?.parent
  }
  return null
}

/** A part that isn't a plain mesh keeps its shape: it moves and grows as a whole. */
function moveWhole(scene: SceneLayer, rig: string, o: ObjectData, bone: string, old: CharacterShape, now: CharacterShape): void {
  const T = scene.skinMatrix(o.id, rig)
  if (!T) return
  const ids = [bone], w = [1]
  const c = new Vector3().setFromMatrixPosition(T), r = Math.max(o.size.w, o.size.h, 1) * 0.25
  const go = (p: Vector3): Vector3 => now.forward(old.back(p, ids, w), ids, w)
  const at = go(c.clone()), k = go(c.clone().add(new Vector3(0, r, 0))).distanceTo(at) / r
  const p0 = scene.worldToDocPoint(c), p1 = scene.worldToDocPoint(at)
  scene.updateObject(o.id, { position: { x: o.position.x + p1.x - p0.x, y: o.position.y + p1.y - p0.y, z: o.position.z + p1.z - p0.z }, size: { w: o.size.w * k, h: o.size.h * k, d: o.size.d * k } })
}

const headBone = (rig: GroupData): NonNullable<GroupData['bones']>[number] | undefined => rig.bones?.find((b) => b.deform !== false && /head|skull/i.test(b.name))

/** Looks a character over the first time: its bones, its floor and where its face is. */
function measure(scene: SceneLayer, rig: GroupData, eyesAt?: [number, number][]): CharacterData {
  const bones = (rig.bones ?? []).map((b) => ({ id: b.id, head: { ...b.head }, tail: { ...b.tail } }))
  let ground = Infinity
  const parts = partsOf(scene, rig.id).filter((o) => o.visible !== false)
  for (const o of parts) {
    const p = scene.skinPoints(o.id, rig.id)
    for (let i = 1; p && i < p.length; i += 3) if (p[i] < ground) ground = p[i]
  }
  const head = findHead(scene, rig, parts, eyesAt)
  return {
    build: {}, face: {}, bones, ground: scene.worldToDocPoint(new Vector3(0, Number.isFinite(ground) ? ground : 0, 0)),
    ...(head ? { head: { at: scene.worldToDocPoint(new Vector3(head.x, head.y, head.z)), cm: head.cm, low: head.low } } : {})
  }
}

/** The part a face and scalp are on. */
function skull(scene: SceneLayer, rig: GroupData, parts: ObjectData[]): ObjectData | null {
  const bone = headBone(rig)
  if (!bone) return null
  let best: ObjectData | null = null, most = 0
  for (const o of parts) {
    if (HAIRY.test(o.name) || EYES.test(o.name)) continue
    const s = share(shares(rig, o), 'head')
    if (s < 0.02 && o.skin) continue
    const p = scene.skinPoints(o.id, rig.id)
    if (!p) continue
    // The widest thing on the head bone, and anything called a head first.
    const y0 = scene.docToWorld(bone.head.x, bone.head.y, 0).y
    let lo = Infinity, hi = -Infinity, up = -Infinity
    for (let i = 0; i < p.length; i += 3) if (p[i + 1] > y0) {
      lo = Math.min(lo, p[i])
      hi = Math.max(hi, p[i])
      up = Math.max(up, p[i + 1])
    }
    const score = (hi - lo) * Math.max(0, up - y0) * (/head|face/i.test(o.name) ? 4 : 1)
    if (score > most) {
      most = score
      best = o
    }
  }
  return best
}

function findHead(scene: SceneLayer, rig: GroupData, parts: ObjectData[], eyesAt?: [number, number][]): HeadPlace | null {
  const bone = headBone(rig), on = skull(scene, rig, parts)
  const points = on && scene.skinPoints(on.id, rig.id)
  if (!bone || !points) return null
  const b = { head: scene.docToWorld(bone.head.x, bone.head.y, bone.head.z), tail: scene.docToWorld(bone.tail.x, bone.tail.y, bone.tail.z) }
  let eyes: Vector3[] | null = null
  if (eyesAt?.length === 2) {
    // From the front: the eyes sit just behind the skin there.
    const [p, q] = eyesAt.map(([x, y]) => scene.docToWorld(x, y, 0))
    const cm = Math.abs(p.x - q.x) / (EYE.x * 2)
    eyes = [p, q].map((e) => {
      let z = -Infinity
      for (let i = 0; i < points.length; i += 3) if (Math.hypot(points[i] - e.x, points[i + 1] - e.y) < cm * 0.8) z = Math.max(z, points[i + 2])
      return new Vector3(e.x, e.y, (Number.isFinite(z) ? z : b.head.z) - 1.25 * cm)
    })
  } else {
    const balls: Vector3[] = []
    for (const o of parts.filter((x) => EYES.test(x.name) && !HAIRY.test(x.name) && !/lid/i.test(x.name))) {
      const p = scene.skinPoints(o.id, rig.id)
      if (!p) continue
      const lo = new Vector3(Infinity, Infinity, Infinity), hi = lo.clone().negate(), v = new Vector3()
      for (let i = 0; i < p.length; i += 3) {
        v.fromArray(p, i)
        lo.min(v)
        hi.max(v)
      }
      if (hi.x - lo.x > (hi.y - lo.y) * 2) {
        // Both eyes in one object.
        const r = (hi.y - lo.y) / 2, y = (lo.y + hi.y) / 2, z = hi.z - r
        balls.push(new Vector3(lo.x + r, y, z), new Vector3(hi.x - r, y, z))
      } else balls.push(lo.add(hi).multiplyScalar(0.5))
    }
    if (balls.length >= 2) eyes = balls.sort((p, q) => p.x - q.x).filter((_, i, l) => i === 0 || i === l.length - 1)
  }
  return placeHead(points, eyes, b)
}

// ── Hair ───────────────────────────────────────────────────────────────────

const HAIR_NAMES = { hair: 'Hair', beard: 'Beard', brows: 'Brows' } as const

function growPart(scene: SceneLayer, rig: GroupData, what: HairPart, spec: HairSpec, headId: string | undefined, notes: string[]): string {
  const d = rig.character!
  const place = headOf(scene, d)
  if (!place) throw new Error(`${what.part}: no head was found on this rig. It needs a bone named head and a mesh there; name its eyeballs Eye L and Eye R, or give eyes.`)
  const parts = partsOf(scene, rig.id)
  const on = headId ? scene.getObject(headId) : skull(scene, rig, parts.filter((o) => o.visible !== false))
  if (!on) throw new Error(`head: there is no 3D object "${headId ?? ''}" for hair to grow on.`)
  const local = (id: string): { positions: Float32Array; indices: ArrayLike<number> | null } | null => {
    const p = scene.skinPoints(id, rig.id)
    if (!p) return null
    for (let i = 0; i < p.length; i += 3) {
      p[i] = (p[i] - place.x) / place.cm
      p[i + 1] = (p[i + 1] - place.y) / place.cm
      p[i + 2] = (p[i + 2] - place.z) / place.cm
    }
    return { positions: p, indices: scene.skinIndex(id) }
  }
  const head = local(on.id)
  if (!head) throw new Error('head: that object is not built yet.')
  const others = parts.filter((o) => o.visible !== false && o.id !== on.id && !HAIRY.test(o.name) && !EYES.test(o.name)).map((o) => local(o.id)).filter((x): x is NonNullable<typeof x> => !!x)
  const mesh = growHair(what, spec, head, new SkinField([head, ...others]))
  if (!mesh.strands) throw new Error(`${what.part}: no strand found a place to grow on "${on.name}".`)
  const p = mesh.positions
  for (let i = 0; i < p.length; i += 3) {
    p[i] = p[i] * place.cm + place.x
    p[i + 1] = p[i + 1] * place.cm + place.y
    p[i + 2] = p[i + 2] * place.cm + place.z
  }
  const like = parts.find((o) => o.visible !== false && (what.part === 'hair' ? /hair/i : what.part === 'beard' ? /beard|m(o)?ustache|hair/i : /brow/i).test(o.name))
  const color = spec.color ?? like?.color ?? '#33251b'
  clearOld(scene, rig.id, what.part, notes)
  const id = addPart(scene, rig.id, HAIR_NAMES[what.part], mesh, { color, finish: 'matte', material: { roughness: 0.6, clearcoat: 0, specular: 0.25 } })
  const bones = scene.boneSegments(rig.id).map((s) => s.id)
  scene.updateObject(id, { skin: { rig: rig.id, bones, weights: addData(rigidWeights(p.length / 3, bones.indexOf(headBone(rig)!.id))), count: p.length / 3 } })
  notes.push(`${what.part}: ${mesh.strands.toLocaleString('en')} strands, ${Math.round(mesh.indices.length / 3).toLocaleString('en')} triangles`)
  return id
}

/** Takes away hair this module grew; hair that came with the model is hidden, not lost. */
function clearOld(scene: SceneLayer, rig: string, part: keyof typeof HAIR_NAMES, notes: string[]): void {
  const is = { hair: /hair/i, beard: /beard|m(o)?ustache/i, brows: /brow/i }[part]
  for (const o of partsOf(scene, rig)) {
    if (!is.test(o.name)) continue
    if (o.made === part) scene.removeObject(o.id)
    else if (o.visible !== false) {
      scene.updateObject(o.id, { visible: false })
      notes.push(`"${o.name}" (${o.id}) is hidden`)
    }
  }
}

function addPart(scene: SceneLayer, rig: string, name: string, m: { positions: Float32Array; normals: Float32Array; indices: Uint32Array; colors?: Float32Array }, look: { color: string; finish: Finish; material?: MaterialData }, made?: string): string {
  const lo = new Vector3(Infinity, Infinity, Infinity), hi = lo.clone().negate(), v = new Vector3()
  for (let i = 0; i < m.positions.length; i += 3) {
    v.fromArray(m.positions, i)
    lo.min(v)
    hi.max(v)
  }
  const s = hi.clone().sub(lo).max(new Vector3(0.5, 0.5, 0.5)), c = lo.clone().add(hi).multiplyScalar(0.5)
  const positions = new Float32Array(m.positions.length), normals = new Float32Array(m.positions.length)
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] = (m.positions[i] - c.x) / s.x
    positions[i + 1] = (m.positions[i + 1] - c.y) / s.y
    positions[i + 2] = (m.positions[i + 2] - c.z) / s.z
    v.set(m.normals[i] * s.x, m.normals[i + 1] * s.y, m.normals[i + 2] * s.z).normalize().toArray(normals, i)
  }
  const asset: MeshAsset = { positions, normals, indices: m.indices, ...(m.colors ? { colors: m.colors } : {}) }
  const id = newId()
  scene.addObject({
    id, name, shape: 'mesh', mesh: addMesh(asset), position: scene.worldToDocPoint(c), rotation: { x: 0, y: 0, z: 0 }, size: { w: s.x, h: s.y, d: s.z },
    color: look.color, finish: look.finish, ...(look.material ? { material: look.material } : {}), made: made ?? name.toLowerCase(), parent: rig
  } as ObjectData)
  if (scene.parentOf(id) !== rig) scene.setParent(id, rig)
  return id
}

// ── Clothes ────────────────────────────────────────────────────────────────

/** The limbs and neck clothes are cut to, from the rig's bones. */
function frameOf(setup: ShapeSetup): Frame {
  const deform = setup.bones.filter((b) => b.deform), role = new Map(deform.map((b) => [b.id, boneRole(b.name)]))
  const limbs = (r: BoneRole): [Vector3, Vector3, Vector3][] =>
    deform.filter((b) => role.get(b.id) === r && role.get(b.parent ?? '') !== r).flatMap((a) => {
      const b = deform.find((x) => x.parent === a.id && role.get(x.id) === r)
      return b ? [[a.head, b.head, b.tail] as [Vector3, Vector3, Vector3]] : []
    })
  const arms = limbs('arm'), legs = limbs('leg'), neck = deform.find((b) => role.get(b.id) === 'neck')
  const top = neck ?? deform.find((b) => role.get(b.id) === 'head')
  if (arms.length < 2 || legs.length < 2 || !top) throw new Error('clothes: the rig needs two arms and two legs of two bones each, and a neck or head bone (rig_3d auto makes them).')
  return { arms, legs, neck: { head: top.head, tail: top.tail } }
}

/** What the character wears over a half of the body: not its skin, hands, feet or head. */
function worn(scene: SceneLayer, rig: GroupData, place: 'upper' | 'lower' | 'both'): ObjectData[] {
  return partsOf(scene, rig.id).filter((o) => {
    if (o.visible === false || !o.skin || o.made === 'skin' || HAIRY.test(o.name) || /\b(body|skin)\b/i.test(o.name)) return false
    const s = shares(rig, o)
    if (share(s, 'head') > 0.05 || share(s, 'hand') > 0.35 || share(s, 'foot') > 0.35) return false
    const up = share(s, ...ROLE_UP), low = share(s, 'pelvis', 'leg', 'foot')
    return place === 'both' ? up + low > 0.6 : place === 'upper' ? up > 0.5 : low > 0.5
  })
}

/** The parts a new garment is measured on: the closest thing the character has at chest and hips. */
function trunkOf(scene: SceneLayer, rig: GroupData, unit: number, hipY: number, shoulderY: number, midX: number): string[] {
  const closest = (y0: number, y1: number, skip: string[]): string | null => {
    let best: string | null = null, near = Infinity
    for (const o of partsOf(scene, rig.id)) {
      if (o.visible === false || HAIRY.test(o.name) || skip.includes(o.id)) continue
      const p = scene.skinPoints(o.id, rig.id)
      if (!p) continue
      // It counts when it goes all the way round and most of the way up.
      const around = new Set<number>()
      let sum = 0, n = 0
      for (let i = 0; i < p.length; i += 3) {
        const dx = (p[i] - midX) / unit, y = p[i + 1]
        if (y < y0 || y > y1 || Math.abs(dx) > 21) continue
        around.add(Math.floor(((Math.atan2(p[i + 2] / unit, dx) + Math.PI) / (2 * Math.PI)) * 11.99) + 12 * Math.floor(((y - y0) / (y1 - y0)) * 3.99))
        sum += Math.hypot(dx, p[i + 2] / unit)
        n++
      }
      if (around.size < 36) continue
      if (sum / n < near) {
        near = sum / n
        best = o.id
      }
    }
    return best
  }
  const h = shoulderY - hipY
  return [...new Set([closest(hipY + h * 0.3, hipY + h * 0.85, []), closest(hipY - 10 * unit, hipY + 6 * unit, [])].filter((x): x is string => !!x))]
}

/** The colour of the character's skin where its hands (or face) are, as drawn. */
function skinLook(scene: SceneLayer, rig: GroupData): { color: string; finish: Finish; material?: MaterialData } {
  const parts = partsOf(scene, rig.id).filter((o) => o.visible !== false && !HAIRY.test(o.name) && !EYES.test(o.name) && !/glove/i.test(o.name))
  const by = (r: BoneRole): ObjectData | undefined => parts.map((o) => ({ o, s: share(shares(rig, o), r) })).filter((x) => x.s > 0.35).sort((a, b) => b.s - a.s)[0]?.o
  const o = by('hand') ?? by('head')
  if (!o) return { color: '#c69c80', finish: 'matte', material: { roughness: 0.55 } }
  const look = { finish: o.finish, ...(o.material ? { material: { ...o.material, textures: undefined, nodes: undefined } } : {}) }
  const asset = getMesh(o.mesh ?? ''), img = asset?.map ? (meshTexture(o.mesh, 'map')?.image as (CanvasImageSource & { width: number; height: number }) | undefined) : undefined
  if (!asset?.uvs || !img?.width) return { color: o.color, ...look }
  const c = document.createElement('canvas')
  c.width = c.height = 128
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(img, 0, 0, 128, 128)
  const px = ctx.getImageData(0, 0, 128, 128).data, sum = [0, 0, 0]
  let n = 0
  for (let i = 0; i < asset.uvs.length; i += 2 * 5) {
    const x = Math.min(127, Math.floor((((asset.uvs[i] % 1) + 1) % 1) * 128)), y = Math.min(127, Math.floor((((asset.uvs[i + 1] % 1) + 1) % 1) * 128))
    for (let k = 0; k < 3; k++) sum[k] += px[(y * 128 + x) * 4 + k]
    n++
  }
  const tint = [1, 3, 5].map((k) => parseInt(o.color.slice(k, k + 2), 16) / 255)
  return { color: `#${sum.map((v, k) => Math.round((v / n) * tint[k]).toString(16).padStart(2, '0')).join('')}`, ...look }
}

const CLOTH: Record<GarmentKind, { color: string; material: MaterialData }> = {
  tank: { color: '#e9e6df', material: { roughness: 0.9, sheen: 0.2, sheenRoughness: 0.8, specular: 0.25 } },
  tshirt: { color: '#e9e6df', material: { roughness: 0.9, sheen: 0.2, sheenRoughness: 0.8, specular: 0.25 } },
  longsleeve: { color: '#3e4650', material: { roughness: 0.9, sheen: 0.2, sheenRoughness: 0.8, specular: 0.25 } },
  sweater: { color: '#7b5f49', material: { roughness: 0.95, sheen: 0.4, sheenRoughness: 0.7, specular: 0.2 } },
  hoodie: { color: '#4a5058', material: { roughness: 0.95, sheen: 0.35, sheenRoughness: 0.8, specular: 0.2 } },
  trousers: { color: '#54503f', material: { roughness: 0.85, sheen: 0.15, sheenRoughness: 0.8, specular: 0.25 } },
  joggers: { color: '#3b3d42', material: { roughness: 0.95, sheen: 0.35, sheenRoughness: 0.8, specular: 0.2 } },
  shorts: { color: '#6b6655', material: { roughness: 0.85, sheen: 0.15, sheenRoughness: 0.8, specular: 0.25 } },
  skirt: { color: '#2f3848', material: { roughness: 0.8, sheen: 0.25, sheenRoughness: 0.6, specular: 0.3 } },
  dress: { color: '#7a2f37', material: { roughness: 0.7, sheen: 0.3, sheenRoughness: 0.5, specular: 0.35 } }
}

function dress(scene: SceneLayer, rigId: string, specs: GarmentSpec[], notes: string[]): string[] {
  const rig = (): GroupData => scene.getGroup(rigId)!
  const { setup } = shapeOf(scene, rig(), rig().character!)
  const frame = frameOf(setup)
  const hipY = frame.legs.reduce((s, l) => s + l[0].y, 0) / frame.legs.length, shoulderY = frame.arms.reduce((s, l) => s + l[0].y, 0) / frame.arms.length
  const unit = (shoulderY - hipY) / 55, midX = frame.arms.reduce((s, l) => s + l[0].x, 0) / frame.arms.length
  let body = rig().character!.body?.filter((id) => scene.getObject(id))
  if (!body?.length) {
    body = trunkOf(scene, rig(), unit, hipY, shoulderY, midX)
    if (!body.length) throw new Error('clothes: nothing on this rig goes round its chest or hips, so there is no body to measure.')
    scene.updateGroup(rigId, { character: { ...rig().character!, body } })
  }
  const read = (id: string): { points: Float32Array; indices: ArrayLike<number> | null } => ({ points: scene.skinPoints(id, rigId)!, indices: scene.skinIndex(id) })
  const mannequin = new Mannequin(body.map(read), frame)
  const made: string[] = [], binds: { object: string; bones: string[] }[] = []
  // Cloth follows only what it is worn on: a hand hanging by the hip must not pull the shirt there.
  const deform = setup.bones.filter((b) => b.deform), role = new Map(deform.map((b) => [b.id, boneRole(b.name)]))
  const follow = (kind: GarmentKind | 'arms' | 'legs'): string[] => {
    const upper = kind === 'arms' || (kind !== 'legs' && garmentPlace(kind) !== 'lower'), lower = kind === 'legs' || (kind !== 'arms' && garmentPlace(kind) !== 'upper')
    const far = ['longsleeve', 'sweater', 'hoodie', 'trousers', 'joggers', 'arms', 'legs'].includes(kind)
    return deform.filter((b) => {
      const r = role.get(b.id)!, first = role.get(b.parent ?? '') !== r
      if (r === 'arm') return upper && (far || first)
      if (r === 'leg') return (lower && (far || first)) || (upper && first && kind !== 'arms')
      if (r === 'chest' || r === 'neck' || r === 'shoulder') return upper
      return r === 'pelvis' || r === 'spine'
    }).map((b) => b.id)
  }
  specs.forEach((s, i) => {
    const kind = s.kind as GarmentKind, place = garmentPlace(kind)
    if (s.replace !== false) {
      const old = worn(scene, rig(), place).filter((o) => !made.includes(o.id))
      for (const o of old) {
        if (o.made === 'garment' && !body!.includes(o.id)) scene.removeObject(o.id)
        else scene.updateObject(o.id, { visible: false })
      }
      const kept = old.filter((o) => scene.getObject(o.id))
      if (kept.length) notes.push(`hidden under the ${GARMENTS[kind].toLowerCase()}: ${kept.map((o) => o.name).join(', ')}`)
    }
    const m = mannequin.make(kind, { seed: i + 1, ...s })
    const look = CLOTH[kind]
    const id = addPart(scene, rigId, s.name?.trim() || GARMENTS[kind], m, { color: s.color ?? look.color, finish: s.finish ?? 'matte', ...(s.finish ? {} : { material: { clearcoat: 0, ...look.material } }) }, 'garment')
    made.push(id)
    binds.push({ object: id, bones: follow(kind) })
    notes.push(`${GARMENTS[kind].toLowerCase()}: ${Math.round(m.indices.length / 3).toLocaleString('en')} triangles`)
  })
  // Skin where nothing covers an arm or a leg any more.
  const shown = partsOf(scene, rigId).filter((o) => o.visible !== false).map((o) => scene.skinPoints(o.id, rigId)).filter((p): p is Float32Array => !!p)
  const bare = (a: Vector3, b: Vector3, t: number, r: number): boolean => {
    const c = a.clone().lerp(b, t)
    return !shown.some((p) => {
      for (let i = 0; i < p.length; i += 3) if (Math.abs(p[i + 1] - c.y) < r && Math.hypot(p[i] - c.x, p[i + 1] - c.y, p[i + 2] - c.z) < r) return true
      return false
    })
  }
  const kinds = specs.map((s) => s.kind as GarmentKind)
  for (const [which, limb, t, r, open] of [['arms', frame.arms[0], 0.35, 9, kinds.some((k) => k === 'tank' || k === 'dress')], ['legs', frame.legs[0], 0.6, 12, false]] as const) {
    if (!bare(limb[1], limb[2], t, r * unit)) continue
    const hands = partsOf(scene, rigId).filter((o) => o.visible !== false && share(shares(rig(), o), 'hand') > 0.35).map((o) => scene.skinPoints(o.id, rigId)).filter((p): p is Float32Array => !!p)
    const m = mannequin.skin(which, open, hands)
    const id = addPart(scene, rigId, which === 'arms' ? 'Arms' : 'Legs', m, skinLook(scene, rig()), 'skin')
    binds.push({ object: id, bones: follow(which) })
    notes.push(`made bare ${which}, which the clothes had left out`)
  }
  bindParts(scene, rigId, binds)
  return made
}

// ── The call ───────────────────────────────────────────────────────────────

function values(given: Record<string, number | null> | undefined, old: Record<string, number>, names: Record<string, string>, where: string): Record<string, number> {
  const out = { ...old }
  for (const [k, v] of Object.entries(given ?? {})) {
    if (!(k in names)) throw new Error(`${where}: there is no "${k}" slider. It has ${Object.keys(names).join(', ')}.`)
    if (v === null) delete out[k]
    else if (typeof v !== 'number' || !(v >= -1 && v <= 1)) throw new Error(`${where}.${k} goes from -1 to 1 (0 is as the character came).`)
    else out[k] = v
  }
  return out
}

function hairPart(part: 'hair' | 'beard' | 'brows', spec: HairSpec): HairPart {
  const styles = { hair: HAIR_STYLES, beard: BEARD_STYLES, brows: BROW_STYLES }[part]
  if (!(spec.style in styles)) throw new Error(`${part}.style is one of ${Object.keys(styles).join(', ')}.`)
  for (const [k, lo, hi] of [['length', 0.1, 4], ['thickness', 0.2, 4], ['curl', 0, 1], ['strands', 50, 40000]] as const) {
    const v = spec[k]
    if (v !== undefined && !(typeof v === 'number' && v >= lo && v <= hi)) throw new Error(`${part}.${k} goes from ${lo} to ${hi}.`)
  }
  color(spec.color, `${part}.color`)
  return { part, style: spec.style } as HairPart
}

function color(c: string | undefined, where: string): void {
  if (c !== undefined && !/^#[0-9a-f]{6}$/i.test(c)) throw new Error(`${where} must be a colour like #33251b.`)
}

export function characterCall(req: CharacterRequest): Record<string, unknown> {
  const rigs = allScenes().flatMap((scene) => scene.groups.filter((g) => g.bones?.length).map((rig) => ({ scene, rig })))
  const { scene, rig: found } = req.id ? findRig(req.id) : rigs.length === 1 ? rigs[0] : (() => { throw new Error(rigs.length ? `There are ${rigs.length} rigs: give id (${rigs.map((r) => `${r.rig.id} ${r.rig.name}`).join(', ')}).` : 'There is no rigged character yet: import one with its bones, or rig a model with rig_3d (auto).') })()
  if (!found.bones?.length) throw new Error(`"${found.name}" has no bones: rig it with rig_3d first.`)
  const rigId = found.id
  // Everything is checked before anything changes.
  const jobs = (['hair', 'beard', 'brows'] as const).flatMap((k) => (req[k] ? [{ spec: req[k]!, what: hairPart(k, req[k]!) }] : []))
  for (const [i, c] of (req.clothes ?? []).entries()) {
    if (!(c.kind in GARMENTS)) throw new Error(`clothes[${i}].kind is one of ${Object.keys(GARMENTS).join(', ')}.`)
    for (const [k, lo, hi] of [['fit', 0.3, 3], ['length', 0.3, 1.6], ['folds', 0, 2]] as const) if (c[k] !== undefined && !(c[k]! >= lo && c[k]! <= hi)) throw new Error(`clothes[${i}].${k} goes from ${lo} to ${hi}.`)
    color(c.color, `clothes[${i}].color`)
  }
  color(req.skin_tint, 'skin_tint')
  if (req.head && !scene.getObject(req.head)) throw new Error(`head: there is no 3D object "${req.head}".`)
  const old = found.character
  const build = values(req.build, req.reset ? {} : (old?.build ?? {}), BUILD_SLIDERS, 'build'), face = values(req.face, req.reset ? {} : (old?.face ?? {}), FACE_SLIDERS, 'face')
  const notes: string[] = [], made: Record<string, string> = {}
  let clothes: string[] = []
  sceneEdit(scene, `Change ${found.name}`, () => {
    if (!scene.getGroup(rigId)!.character || req.eyes) {
      if (req.eyes && old && (Object.keys(old.build).length || Object.keys(old.face).length)) setSliders(scene, rigId, {}, {})
      scene.updateGroup(rigId, { character: { ...measure(scene, scene.getGroup(rigId)!, req.eyes), ...(old?.body ? { body: old.body } : {}) } })
    }
    const making = jobs.length > 0 || !!req.clothes?.length
    // New parts are made for the character as it came, and take its shape with the rest.
    if (making) setSliders(scene, rigId, {}, {})
    const rig = (): GroupData => scene.getGroup(rigId)!
    const poses = new Map(rig().bones!.filter((b) => b.pose).map((b) => [b.id, b.pose!]))
    if (making && poses.size) scene.updateGroup(rigId, { bones: rig().bones!.map((b) => ({ ...b, pose: undefined })) })
    if (req.clothes?.length) clothes = dress(scene, rigId, req.clothes, notes)
    for (const k of ['hair', 'beard', 'brows'] as const) if (req[k] === null) clearOld(scene, rigId, k, notes)
    for (const j of jobs) made[j.what.part] = growPart(scene, rig(), j.what, j.spec, req.head, notes)
    if (making && poses.size) scene.updateGroup(rigId, { bones: rig().bones!.map((b) => (poses.has(b.id) ? { ...b, pose: poses.get(b.id) } : b)) })
    if (Object.keys(face).length && !rig().character!.head) throw new Error('face: no head was found on this rig. It needs a bone named head and a mesh there; name its eyeballs Eye L and Eye R, or give eyes.')
    setSliders(scene, rigId, build, face)
    if (req.skin_tint) {
      const skins = partsOf(scene, rigId).filter((o) => {
        if (HAIRY.test(o.name) || EYES.test(o.name)) return false
        const s = shares(rig(), o)
        return o.made === 'skin' || share(s, 'head') > 0.5 || share(s, 'hand') > 0.5 || /\b(skin|body)\b/i.test(o.name)
      })
      for (const o of skins) scene.updateObject(o.id, { color: req.skin_tint })
      notes.push(`tinted ${skins.map((o) => o.name).join(', ') || 'nothing: no skin was found'}`)
    }
  })
  scene.render()
  return { ...describeCharacter(scene, scene.getGroup(rigId)!), ...(Object.keys(made).length ? { made } : {}), ...(clothes.length ? { clothes } : {}), ...(notes.length ? { notes } : {}) }
}

export function describeCharacter(scene: SceneLayer, rig: GroupData): Record<string, unknown> {
  const c = rig.character
  return {
    id: rig.id, name: rig.name, build: c?.build ?? {}, face: c?.face ?? {}, ...(c ? { head_found: !!c.head } : {}),
    parts: partsOf(scene, rig.id).map((o) => ({ id: o.id, name: o.name, ...(o.visible === false ? { hidden: true } : {}), ...(o.made ? { made: o.made } : {}) }))
  }
}

export type { HairMesh }
