// Characters with their skeletons, for model files: a rig's bones as joints,
// its skinned objects with their weights, objects that ride on a bone as parts
// that move with it, shape keys as morph targets, and every action (plus the
// timeline) as an animation clip with IK worked out. The model is written in
// its bind pose, one skeleton to a rig, the joints free of scale, standing on
// the ground at the origin, which is how game engines want it.

import {
  AnimationClip, Bone, Box3, BufferAttribute, BufferGeometry, Group, Matrix3, Matrix4, Mesh, NumberKeyframeTrack, Quaternion,
  QuaternionKeyframeTrack, Skeleton, SkinnedMesh, Vector3, VectorKeyframeTrack, type KeyframeTrack, type Material
} from 'three'
import { actionChannel, objKey, sampleScene, sampleTrack, type ActionData, type SceneAnim } from '../motion/model'
import * as M from '../motion/motion'
import { getData } from './data-store'
import { getMesh } from './mesh-store'
import { hasModifiers } from './modifiers'
import { boneLength, WEIGHT_STRIDE } from './rig'
import { raiseAgain } from './displace'
import type { RaisedShape } from './relief'
import type { SceneLayer } from './scene-layer'
import { pick } from './simplify-lod'
import { gridOf, splitTiles, tileMaterial } from './tiles'
import type { BoneData, ObjectData } from './types'

export type BoneNames = 'sxpaint' | 'unreal'

export interface SkeletonSpec {
  /** Actions to write, by name; true (the default) for all of them and the timeline, false for none. */
  animations?: boolean | string[]
  /** Frames per second the clips are sampled at. Default 30. */
  fps?: number
  /** 'unreal' names a biped's bones as Unreal's mannequin does (pelvis, upperarm_l …). */
  boneNames?: BoneNames
  /** Put a bone called root on the ground under everything. Default true. */
  rootBone?: boolean
  /** Where the model's origin is: under the character's feet (default) or the canvas centre. */
  origin?: 'ground' | 'canvas'
  /** glTF: the parts of a character as the material slots of one mesh, which is one skeletal mesh in an engine. Default true. */
  combine?: boolean
}

export interface SkeletonInfo {
  rigs: { name: string; bones: string[] }[]
  clips: { name: string; seconds: number }[]
  notes: string[]
}

/** Whether an export of these objects would have bones in it. */
export function hasSkeleton(scene: SceneLayer, only?: Set<string>): boolean {
  return scene.exportParts(only).some(({ object }) => !!rigOf(scene, object))
}

/** The bone an object rides on (itself or through a group it is in), if any. */
function rideBone(scene: SceneLayer, id: string): string | undefined {
  for (const at of [id, ...scene.ancestors(id)]) {
    const n = scene.getObject(at) ?? scene.getGroup(at)
    const c = n?.constraints?.find((x) => x.kind === 'child_of' && x.target && scene.getBone(x.target))
    if (c) return c.target
  }
  return undefined
}

function rigOf(scene: SceneLayer, o: ObjectData): string | undefined {
  if (o.skin && scene.getGroup(o.skin.rig)?.bones?.length) return o.skin.rig
  const b = rideBone(scene, o.id)
  return b ? scene.getBone(b)?.rig.id : undefined
}

const UNREAL: Record<string, string> = {
  hips: 'pelvis', spine: 'spine_01', chest: 'spine_02', neck: 'neck_01', head: 'head',
  shoulder: 'clavicle', upper_arm: 'upperarm', forearm: 'lowerarm', hand: 'hand',
  thigh: 'thigh', shin: 'calf', foot: 'foot', toe: 'ball'
}

/** A bone's name as Unreal's mannequin has it; names it has no word for only lose their dots. */
export function unrealBoneName(name: string): string {
  const m = /^(.*?)[._ ]([lr])$/i.exec(name)
  const side = m ? `_${m[2].toLowerCase()}` : ''
  const base = (m ? m[1] : name).toLowerCase()
  const finger = /^(thumb|index|middle|ring|pinky)[._]?0*(\d+)$/.exec(base)
  if (finger) return `${finger[1]}_${finger[2].padStart(2, '0')}${side}`
  return `${UNREAL[base] ?? base.replace(/[^a-z0-9_]+/g, '_')}${side}`
}

interface RigBuild {
  id: string
  name: string
  joints: { id: string; bone: BoneData; parent?: string; world: Matrix4; node: Bone }[]
  index: Map<string, number>
  /** Joint 0 when a root bone was added. */
  root?: Bone
  skeleton: Skeleton
  group: Group
  /** Uniform scale the rig's group gives its bones. */
  size: number
}

/** A joint's place in the file: the world matrix moved and scaled by `S`, its own scale divided by `size`. */
function jointMatrix(S: Matrix4, k: number, world: Matrix4, size: number): Matrix4 {
  const inv = 1 / (size * k)
  return S.clone().multiply(world).multiply(new Matrix4().makeScale(inv, inv, inv))
}

function scaleOf(m: Matrix4): number {
  return m.getMaxScaleOnAxis() || 1
}

/**
 * The layer's shown objects in file units (`k` of them to a document pixel),
 * skinned to skeletons, with their clips.
 */
export function skeletalGroup(scene: SceneLayer, only: Set<string> | undefined, k: number, spec: SkeletonSpec = {}): { root: Group; clips: AnimationClip[]; info: SkeletonInfo } {
  const parts = scene.exportParts(only).flatMap(byTile)
  const root = new Group()
  root.name = scene.layer.name || 'Model'
  const info: SkeletonInfo = { rigs: [], clips: [], notes: [] }
  const rigIds = [...new Set(parts.map((p) => rigOf(scene, p.object)).filter((x): x is string => !!x))]
  const now = new Map(rigIds.map((id) => [id, scene.posedBones(id, null)]))

  // What moves each part, and where it sits when the bones are at rest.
  const rests = new Map(rigIds.map((id) => [id, scene.restBones(id)]))
  const restWorld = new Map([...rests.values()].flat().map((b) => [b.id, b.world]))
  const used = new Set<string>()
  const items = parts.map((p) => {
    const o = p.object
    const rig = rigOf(scene, o)
    const count = p.geometry.getAttribute('position').count
    let weights: Float32Array | undefined
    let world = p.world
    let ride: string | undefined
    if (rig && o.skin?.rig === rig) {
      weights = p.weights ?? getData(o.skin.weights)
      if (!weights || weights.length !== count * WEIGHT_STRIDE) {
        info.notes.push(`"${o.name}" changed since it was bound to the rig, so it has no weights in the file; bind it again.`)
        weights = undefined
      } else {
        for (let i = 0; i < weights.length; i += WEIGHT_STRIDE) for (let j = 0; j < 4; j++) if (weights[i + 4 + j] > 0) used.add(o.skin.bones[weights[i + j] | 0])
      }
    } else if (rig) {
      ride = rideBone(scene, o.id)!
      used.add(ride)
      // Back to where it is with the bone at rest: undo the bone's change from rest.
      const P = now.get(rig)!.get(ride)!, R = restWorld.get(ride)!
      world = R.clone().multiply(P.clone().invert()).multiply(p.world)
    }
    return { ...p, rig, weights, ride, world, count }
  })
  const loose = items.filter((i) => !i.rig || (!i.weights && !i.ride))
  if (loose.length && rigIds.length) info.notes.push(`${loose.length} object${loose.length === 1 ? ' is' : 's are'} not bound to a bone (${loose.slice(0, 4).map((i) => i.object.name).join(', ')}${loose.length > 4 ? ' …' : ''}), so ${loose.length === 1 ? 'it stays' : 'they stay'} still when the character moves.`)

  // The ground under the character: the lowest point of what moves, the first top bone's middle.
  const origin = new Vector3()
  if (spec.origin !== 'canvas' && rigIds.length) {
    const box = new Box3()
    const v = new Vector3()
    for (const i of items) {
      if (!i.weights && !i.ride) continue
      const pos = i.geometry.getAttribute('position')
      const step = Math.max(1, Math.floor(pos.count / 50000))
      for (let j = 0; j < pos.count; j += step) box.expandByPoint(v.fromBufferAttribute(pos, j).applyMatrix4(i.world))
    }
    const top = rests.get(rigIds[0])!.find((b) => !b.parent && b.bone.deform !== false) ?? rests.get(rigIds[0])![0]
    const at = new Vector3().setFromMatrixPosition(top.world)
    if (!box.isEmpty()) origin.set(at.x, box.min.y, at.z)
  }
  const S = new Matrix4().makeScale(k, k, k).multiply(new Matrix4().makeTranslation(-origin.x, -origin.y, -origin.z))

  // Skeletons.
  const rigs = new Map<string, RigBuild>()
  for (const id of rigIds) {
    const all = rests.get(id)!
    const keep = new Set(all.filter((b) => b.bone.deform !== false || used.has(b.id)).map((b) => b.id))
    for (const b of all) if (keep.has(b.id)) for (let p = b.parent; p; p = all.find((x) => x.id === p)?.parent) keep.add(p)
    const group = new Group()
    group.name = scene.getGroup(id)!.name
    root.add(group)
    const taken = new Set<string>()
    const nameFor = (name: string): string => {
      const base = spec.boneNames === 'unreal' ? unrealBoneName(name) : name
      let n = base
      for (let i = 2; taken.has(n.toLowerCase()); i++) n = `${base}_${i}`
      taken.add(n.toLowerCase())
      return n
    }
    const wantRoot = spec.rootBone !== false && !all.some((b) => keep.has(b.id) && /^root$/i.test(b.bone.name))
    let top: Bone | undefined
    if (wantRoot) {
      top = new Bone()
      top.name = nameFor('root')
      group.add(top)
    }
    const size = scaleOf(all[0].world)
    const joints: RigBuild['joints'] = []
    const nodes = new Map<string, Bone>()
    const mats = new Map<string, Matrix4>()
    for (const b of all) {
      if (!keep.has(b.id)) continue
      const node = new Bone()
      node.name = nameFor(b.bone.name)
      // How long the bone is, which a joint can't say: sxpaint reads it back.
      node.userData.length = boneLength(b.bone) * size * k
      const m = jointMatrix(S, k, b.world, size)
      const parent = b.parent ? mats.get(b.parent) : undefined
      ;(parent ? m.clone().premultiply(parent.clone().invert()) : m).decompose(node.position, node.quaternion, node.scale)
      node.scale.set(1, 1, 1)
      ;(b.parent ? nodes.get(b.parent)! : top ?? group).add(node)
      nodes.set(b.id, node)
      mats.set(b.id, m)
      joints.push({ id: b.id, bone: b.bone, parent: b.parent, world: b.world, node })
    }
    group.updateMatrixWorld(true)
    const list = [...(top ? [top] : []), ...joints.map((j) => j.node)]
    const index = new Map(joints.map((j, i) => [j.id, i + (top ? 1 : 0)]))
    rigs.set(id, { id, name: group.name, joints, index, root: top, skeleton: new Skeleton(list), group, size })
    info.rigs.push({ name: group.name, bones: list.map((n) => n.name) })
  }

  // Meshes, their points already in the file's space.
  const morphed: { mesh: Mesh; object: ObjectData }[] = []
  for (const i of items) {
    const rig = i.rig ? rigs.get(i.rig) : undefined
    const M4 = S.clone().multiply(i.world)
    const geo = movedGeometry(i.geometry, M4)
    const shapes = i.object.shapeKeys?.length && !hasModifiers(i.object) ? addMorphs(geo, i.object, M4, i.shape, i.from) : []
    let mesh: Mesh
    if (rig && (i.weights || i.ride)) {
      const joint = new Uint16Array(i.count * 4)
      const weight = new Float32Array(i.count * 4)
      if (i.weights) {
        const to = i.object.skin!.bones.map((b) => rig.index.get(b) ?? 0)
        for (let v = 0; v < i.count; v++) {
          let total = 0
          for (let j = 0; j < 4; j++) total += Math.max(0, i.weights[v * WEIGHT_STRIDE + 4 + j])
          if (total < 1e-6) weight[v * 4] = 1
          else for (let j = 0; j < 4; j++) {
            const w = Math.max(0, i.weights[v * WEIGHT_STRIDE + 4 + j]) / total
            weight[v * 4 + j] = w
            joint[v * 4 + j] = w > 0 ? to[i.weights[v * WEIGHT_STRIDE + j] | 0] ?? 0 : 0
          }
        }
      } else {
        const at = rig.index.get(i.ride!) ?? 0
        for (let v = 0; v < i.count; v++) {
          joint[v * 4] = at
          weight[v * 4] = 1
        }
      }
      geo.setAttribute('skinIndex', new BufferAttribute(joint, 4))
      geo.setAttribute('skinWeight', new BufferAttribute(weight, 4))
      const skinned = new SkinnedMesh(geo, scene.exportMaterial(i.object, i.material))
      skinned.bind(rig.skeleton, new Matrix4())
      mesh = skinned
      rig.group.add(mesh)
    } else {
      mesh = new Mesh(geo, scene.exportMaterial(i.object, i.material))
      root.add(mesh)
    }
    mesh.name = i.tile ? `${i.object.name} tile ${i.tile}` : i.object.name
    mesh.userData.sxId = i.object.id
    ;(mesh.material as Material).name ||= i.object.name
    if (shapes.length) {
      mesh.updateMorphTargets()
      mesh.morphTargetDictionary = Object.fromEntries(shapes.map((s, n) => [s, n]))
      i.object.shapeKeys!.forEach((s, n) => (mesh.morphTargetInfluences![n] = s.value))
      morphed.push({ mesh, object: i.object })
    }
  }
  root.updateMatrixWorld(true)

  const clips = spec.animations === false ? [] : makeClips(scene, rigs, S, k, spec, morphed, info)
  info.clips = clips.map((c) => ({ name: c.name, seconds: Math.round(c.duration * 1000) / 1000 }))
  return { root, clips, info }
}

/** A copy of a geometry with its points and normals moved by `m` (turned right way out again when it mirrors). */
function movedGeometry(src: BufferGeometry, m: Matrix4): BufferGeometry {
  const g = new BufferGeometry()
  for (const [name, a] of Object.entries(src.attributes)) if (name !== 'position' && name !== 'normal' && name !== 'tangent') g.setAttribute(name, a)
  g.setAttribute('position', (src.getAttribute('position').clone() as BufferAttribute).applyMatrix4(m))
  const n = src.getAttribute('normal')
  if (n) g.setAttribute('normal', (n.clone() as BufferAttribute).applyNormalMatrix(new Matrix3().getNormalMatrix(m)))
  if (src.index) g.setIndex(src.index)
  if (m.determinant() < 0) {
    const count = src.index ? src.index.count : g.getAttribute('position').count
    const idx = new Uint32Array(count)
    for (let i = 0; i < count; i++) idx[i] = src.index ? src.index.getX(i) : i
    for (let i = 0; i + 2 < count; i += 3) [idx[i + 1], idx[i + 2]] = [idx[i + 2], idx[i + 1]]
    g.setIndex(new BufferAttribute(idx, 1))
  }
  return g
}

/** Shape keys as morph targets on a geometry made from the object's basis; returns their names. */
type Part = ReturnType<SceneLayer['exportParts']>[number]

/** An object spread over texture tiles goes into the file as one mesh per tile, each with its own pictures. */
function byTile(p: Part): (Part & { tile?: number; from?: Uint32Array })[] {
  if (!p.tiles) return [p]
  const count = p.geometry.getAttribute('position').count
  const weights = p.weights ?? (p.object.skin ? getData(p.object.skin.weights) : undefined)
  const whole = weights && weights.length === count * WEIGHT_STRIDE ? (weights as Float32Array) : undefined
  return splitTiles(p.geometry, gridOf(p.object)).map((t) => ({
    ...p, geometry: t.geometry, material: tileMaterial(p.tiles!, t.tile), weights: whole && pick(whole, WEIGHT_STRIDE, t.from), tile: t.tile + 1, from: t.from
  }))
}

function addMorphs(geo: BufferGeometry, o: ObjectData, m: Matrix4, shape?: RaisedShape, from?: Uint32Array): string[] {
  // Raised detail sits on the basis and on every key alike.
  const raised = (id: string): { positions: ArrayLike<number>; normals: ArrayLike<number> } | undefined => {
    const mesh = getMesh(id)
    if (!mesh) return mesh
    const r = shape?.recipe ? raiseAgain(shape.recipe, shape.index, mesh.positions, mesh.normals) : { position: mesh.positions, normal: mesh.normals }
    // One texture tile of it: only the points that tile uses.
    if (!from) return { positions: r.position, normals: r.normal }
    if (from.some((v) => v * 3 + 2 >= r.position.length)) return undefined
    return { positions: pick(r.position, 3, from), normals: pick(r.normal, 3, from) }
  }
  const basis = raised(o.mesh ?? '')
  const keys = (o.shapeKeys ?? []).map((s) => ({ s, mesh: raised(s.mesh) }))
  const count = geo.getAttribute('position').count
  if (!basis || basis.positions.length !== count * 3 || keys.some((x) => !x.mesh || x.mesh.positions.length !== count * 3)) return []
  const nm = new Matrix3().getNormalMatrix(m)
  // The drawn geometry has the keys mixed in at their resting values: the file starts from the plain basis.
  const pos = new BufferAttribute(new Float32Array(basis.positions), 3).applyMatrix4(m)
  const nor = new BufferAttribute(new Float32Array(basis.normals), 3).applyNormalMatrix(nm)
  geo.setAttribute('position', pos)
  geo.setAttribute('normal', nor)
  const P: BufferAttribute[] = [], N: BufferAttribute[] = []
  for (const { s, mesh } of keys) {
    const p = new BufferAttribute(new Float32Array(mesh!.positions), 3).applyMatrix4(m)
    const n = new BufferAttribute(new Float32Array(mesh!.normals), 3).applyNormalMatrix(nm)
    for (let i = 0; i < count * 3; i++) {
      p.array[i] -= pos.array[i]
      n.array[i] -= nor.array[i]
    }
    p.name = n.name = s.name
    P.push(p)
    N.push(n)
  }
  geo.morphAttributes.position = P
  geo.morphAttributes.normal = N
  geo.morphTargetsRelative = true
  return keys.map((x) => x.s.name)
}

/** Every action that moves these rigs, the timeline when it moves them, and the resting pose, sampled. */
function makeClips(scene: SceneLayer, rigs: Map<string, RigBuild>, S: Matrix4, k: number, spec: SkeletonSpec, morphed: { mesh: Mesh; object: ObjectData }[], info: SkeletonInfo): AnimationClip[] {
  const fps = Math.max(1, Math.min(120, spec.fps ?? 30))
  const doc = M.doc()
  const only = Array.isArray(spec.animations) ? spec.animations.map((s) => s.toLowerCase()) : null
  const known = new Set<string>()
  const wanted = (name: string): boolean => {
    known.add(name.toLowerCase())
    return !only || only.includes(name.toLowerCase())
  }
  const out: AnimationClip[] = []
  const names = new Set<string>()
  const add = (name: string, seconds: number, at: (t: number) => SceneAnim | null, faces: boolean, list = [...rigs.values()]): void => {
    const frames = Math.max(2, Math.round(seconds * fps) + 1)
    const times = new Float32Array(frames)
    for (let i = 0; i < frames; i++) times[i] = seconds > 0 ? (seconds * i) / (frames - 1) : i / fps
    const tracks: KeyframeTrack[] = []
    const samples = Array.from(times, (t) => at(Math.min(t, seconds)))
    for (const rig of list) {
      const posed = samples.map((a) => scene.posedBones(rig.id, a?.objects ?? null))
      tracks.push(...boneTracks(rig, posed, times, S, k))
    }
    if (faces) {
      for (const { mesh, object } of morphed) {
        const keys = object.shapeKeys!
        const v = new Float32Array(frames * keys.length)
        samples.forEach((a, f) => keys.forEach((s, n) => (v[f * keys.length + n] = a?.shapes?.[object.id]?.[s.id] ?? s.value)))
        if (samples.some((a) => a?.shapes?.[object.id])) tracks.push(new NumberKeyframeTrack(`${mesh.uuid}.morphTargetInfluences`, times, v))
      }
    }
    if (!tracks.length) return
    let n = name
    for (let i = 2; names.has(n.toLowerCase()); i++) n = `${name} ${i}`
    names.add(n.toLowerCase())
    out.push(new AnimationClip(n, times[frames - 1], tracks))
  }

  for (const rig of rigs.values()) {
    const bones = new Map((scene.getGroup(rig.id)!.bones ?? []).map((b) => [b.name.toLowerCase(), b.id]))
    for (const a of doc.actions ?? []) {
      if (a.kind !== 'action' || !(a.length > 0)) continue
      if (!Object.keys(a.channels).some((c) => bones.has(actionChannel(c)?.bone.toLowerCase() ?? ''))) continue
      if (wanted(a.name)) add(a.name, a.length, (t) => actionAt(a, bones, t), false, [rig])
    }
  }
  // The timeline, when something on it moves a rig (or a face).
  const motion = scene.layer.motion
  if (motion && doc.duration > 0) {
    const ids = new Set([...rigs.values()].flatMap((r) => (scene.getGroup(r.id)!.bones ?? []).map((b) => b.id)))
    const moves = !!motion.strips?.some((s) => rigs.has(s.rig) && !s.muted) ||
      [...Object.keys(motion.tracks), ...Object.keys(motion.drivers ?? {})].some((key) => key.startsWith('shape:') ? morphed.some((m) => key.includes(m.object.id)) : [...ids].some((id) => key.startsWith(objKey(id, 'x').slice(0, -1))))
    if (moves && wanted('Timeline')) add('Timeline', doc.duration, (t) => sampleScene(motion, t, doc), true)
  }
  // A character posed by hand opens in its bind pose; its pose comes along as a clip.
  const posed = [...rigs.values()].some((r) => {
    const p = scene.posedBones(r.id, null)
    return r.joints.some((j) => p.get(j.id)!.elements.some((v, i) => Math.abs(v - j.world.elements[i]) > (i > 11 ? 0.05 : 1e-3)))
  })
  if (posed && wanted('Pose')) add('Pose', 0, () => null, false)
  if (only) {
    const missing = only.filter((n) => !known.has(n))
    if (missing.length) throw new Error(`animations: there is no action ${missing.map((n) => `"${n}"`).join(', ')} for this character (it has ${[...known].join(', ') || 'none'}).`)
  }
  if (!out.length && !only) info.notes.push('No animations: the file has the skeleton only. Make actions with animation_clips to bring moves along.')
  return out
}

function actionAt(a: ActionData, bones: Map<string, string>, t: number): SceneAnim {
  const objects: SceneAnim['objects'] = {}
  for (const [key, keys] of Object.entries(a.channels)) {
    const ch = keys?.length ? actionChannel(key) : null
    const id = ch && bones.get(ch.bone.toLowerCase())
    if (ch && id) (objects[id] ??= {})[ch.prop] = sampleTrack(keys!, t)
  }
  return { objects, values: {} }
}

/** One rig's joints over time, as local moves, turns and scales. Still ones keep two keys, so a clip always sets every joint. */
function boneTracks(rig: RigBuild, posed: Map<string, Matrix4>[], times: Float32Array, S: Matrix4, k: number): KeyframeTrack[] {
  const n = times.length
  const tracks: KeyframeTrack[] = []
  const p = new Vector3(), q = new Quaternion(), s = new Vector3(), last = new Quaternion()
  const world = rig.joints.map((j) => posed.map((m) => jointMatrix(S, k, m.get(j.id)!, rig.size)))
  const at = new Map(rig.joints.map((j, i) => [j.id, i]))
  rig.joints.forEach((j, ji) => {
    const P = new Float32Array(n * 3), Q = new Float32Array(n * 4), C = new Float32Array(n * 3)
    for (let f = 0; f < n; f++) {
      const m = j.parent ? world[at.get(j.parent)!][f].clone().invert().multiply(world[ji][f]) : world[ji][f]
      m.decompose(p, q, s)
      // The short way round between frames.
      if (f && last.dot(q) < 0) q.set(-q.x, -q.y, -q.z, -q.w)
      last.copy(q)
      p.toArray(P, f * 3)
      q.toArray(Q, f * 4)
      s.toArray(C, f * 3)
    }
    const put = (prop: 'position' | 'quaternion' | 'scale', v: Float32Array, size: number, eps: number): void => {
      let still = true
      for (let i = size; still && i < v.length; i++) if (Math.abs(v[i] - v[i % size]) > eps) still = false
      const T = still ? new Float32Array([times[0], times[n - 1]]) : times
      const V = still ? new Float32Array([...v.subarray(0, size), ...v.subarray(0, size)]) : v
      const name = `${j.node.uuid}.${prop}`
      tracks.push(prop === 'quaternion' ? new QuaternionKeyframeTrack(name, T, V) : new VectorKeyframeTrack(name, T, V))
    }
    put('position', P, 3, 1e-6 * Math.max(1, k * 1000))
    put('quaternion', Q, 4, 1e-6)
    put('scale', C, 3, 1e-5)
  })
  return tracks
}
