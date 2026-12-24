// Connects 3D layers to Motion: how 3D object, light and camera channels read
// their resting values, how a static change is applied, and auto-keying of
// edits made with the 3D handles while the timeline is open.

import { editor } from '../engine/editor'
import type { Layer } from '../engine/layer'
import { graphKey, OBJ_DEFS, SCENE_DEFS, objKey, type ObjProp } from '../motion/model'
import * as M from '../motion/motion'
import { isSceneLayer, type SceneLayer } from './scene-layer'
import { sceneEdit } from './state'
import { Vector3 } from 'three'
import { registerRigLookup } from '../motion/clips'
import { patchStep } from './geo/edit'
import type { GeoPort } from './geo/graph'
import { asNumbers, partsOf, withNumbers } from './geo/refs'
import { getGraph } from './geo/store'
import { poseValues } from './rig'
import type { BoneData, BonePose, GroupData, ModifierData, ObjectData, Vec3 } from './types'

const DEG = Math.PI / 180
const round = (n: number): number => Math.round(n * 1000) / 1000

function sceneOf(layer: Layer): SceneLayer | null {
  return layer.kind === '3d' && isSceneLayer(layer.scene) ? layer.scene : null
}

/** An object's resting value for a channel. */
export function objValue(o: ObjectData, prop: ObjProp): number {
  switch (prop) {
    case 'x': return o.position.x
    case 'y': return o.position.y
    case 'z': return o.position.z
    case 'rotation_x': return round(o.rotation.x / DEG)
    case 'rotation_y': return round(o.rotation.y / DEG)
    case 'rotation_z': return round(-o.rotation.z / DEG)
    default: return 1
  }
}

function objPatch(o: ObjectData, prop: ObjProp, v: number): Partial<ObjectData> | null {
  switch (prop) {
    case 'x': return { position: { ...o.position, x: v } }
    case 'y': return { position: { ...o.position, y: v } }
    case 'z': return { position: { ...o.position, z: v } }
    case 'rotation_x': return { rotation: { ...o.rotation, x: v * DEG } }
    case 'rotation_y': return { rotation: { ...o.rotation, y: v * DEG } }
    case 'rotation_z': return { rotation: { ...o.rotation, z: -v * DEG } }
    case 'scale': return { size: { w: o.size.w * v, h: o.size.h * v, d: o.size.d * v } }
    default: return null
  }
}

/** A group's channels: its position, turn and scale (opacity rests at 1). */
function groupValue(g: GroupData, prop: ObjProp): number {
  if (prop === 'scale') return 1
  return objValue({ position: g.position, rotation: g.rotation } as ObjectData, prop)
}

function groupPatch(g: GroupData, prop: ObjProp, v: number): Partial<GroupData> | null {
  if (prop === 'scale') return { scale: g.scale * v }
  const p = objPatch({ position: g.position, rotation: g.rotation, size: { w: 1, h: 1, d: 1 } } as ObjectData, prop, v)
  return p ? { ...(p.position ? { position: p.position } : {}), ...(p.rotation ? { rotation: p.rotation } : {}) } : null
}

/** A bone's pose channels: its turn (degrees), shift (pixels) and scale. */
export function boneValue(b: BoneData, prop: ObjProp): number {
  if (prop === 'opacity') return 1
  return poseValues(b.pose)[prop]
}

export function bonePose(b: BoneData, prop: ObjProp, v: number): BonePose | null {
  const p = b.pose ?? {}
  const vec = (src: Vec3 | undefined, k: 'x' | 'y' | 'z'): Vec3 => ({ x: src?.x ?? 0, y: src?.y ?? 0, z: src?.z ?? 0, [k]: v })
  switch (prop) {
    case 'x': case 'y': case 'z': return { ...p, position: vec(p.position, prop) }
    case 'rotation_x': return { ...p, rotation: vec(p.rotation, 'x') }
    case 'rotation_y': return { ...p, rotation: vec(p.rotation, 'y') }
    case 'rotation_z': return { ...p, rotation: vec(p.rotation, 'z') }
    case 'scale': return { ...p, scale: Math.max(0.01, v) }
    default: return null
  }
}

/** The input of a geometry graph a channel moves, if it is still there and made of numbers. */
function graphInput(layer: Layer, ch: { id: string; step: string; input: string; part?: number }): { scene: SceneLayer; object: ObjectData; step: ModifierData; port: GeoPort } | null {
  const scene = sceneOf(layer), object = scene?.getObject(ch.id), step = object?.modifiers?.find((m) => m.id === ch.step)
  const port = getGraph(step?.graph)?.inputs.find((p) => p.name === ch.input)
  return scene && object && step && port && partsOf(port.kind) === (ch.part === undefined ? 1 : 3) ? { scene, object, step, port } : null
}

/** The channels of an object's graph inputs, for lists of what can move. */
export function graphChannels(object: ObjectData): { key: string; name: string; label: string }[] {
  return (object.modifiers ?? []).flatMap((m) => (getGraph(m.graph)?.inputs ?? []).flatMap((p) => {
    const n = partsOf(p.kind), label = p.label ?? p.name
    if (n === 1) return [{ key: graphKey(object.id, m.id, p.name), name: p.name, label }]
    const parts = p.kind === 'color' ? ['red', 'green', 'blue'] : ['X', 'Y', 'Z']
    return Array.from({ length: n }, (_, i) => ({ key: graphKey(object.id, m.id, p.name, i), name: `${p.name}.${parts[i].toLowerCase()}`, label: `${label} ${parts[i]}` }))
  }))
}

let installed = false

export function installThreeChannels(): void {
  if (installed) return
  installed = true
  M.registerChannelSource('obj', {
    get(layer, ch) {
      if (ch.kind !== 'obj') return undefined
      const scene = sceneOf(layer)
      const o = scene?.getObject(ch.id)
      if (o) return objValue(o, ch.prop)
      const g = scene?.getGroup(ch.id)
      if (g) return groupValue(g, ch.prop)
      const b = scene?.getBone(ch.id)
      return b ? boneValue(b.bone, ch.prop) : undefined
    },
    set(layer, ch, v) {
      if (ch.kind !== 'obj') return
      const scene = sceneOf(layer)
      if (!scene) return
      const o = scene.getObject(ch.id)
      if (o) {
        const patch = objPatch(o, ch.prop, v)
        if (patch) sceneEdit(scene, 'Edit 3D object', () => scene.updateObject(ch.id, patch))
      } else if (scene.getGroup(ch.id)) {
        const g = scene.getGroup(ch.id)
        const patch = g && groupPatch(g, ch.prop, v)
        if (patch) sceneEdit(scene, 'Edit 3D group', () => scene.updateGroup(ch.id, patch))
      } else {
        const b = scene.getBone(ch.id)
        const pose = b && bonePose(b.bone, ch.prop, v)
        if (pose) sceneEdit(scene, 'Pose bone', () => scene.updateBone(ch.id, { pose }))
      }
      scene.render()
    },
    def(layer, ch) {
      if (ch.kind !== 'obj') return null
      const scene = sceneOf(layer)
      const bone = scene?.getBone(ch.id)
      if (bone) {
        const unit = ch.prop.startsWith('rotation') ? '°' : ch.prop === 'scale' ? '×' : 'px'
        return { label: `${bone.rig.name} · ${bone.bone.name} · ${OBJ_DEFS[ch.prop].label}`, unit, rest: ch.prop === 'scale' ? 1 : 0 }
      }
      const name = scene?.getObject(ch.id)?.name ?? scene?.getGroup(ch.id)?.name ?? 'Object'
      return { label: `${name} · ${OBJ_DEFS[ch.prop].label}` }
    }
  })
  registerRigLookup((id) => {
    for (const layer of editor.layers) {
      const scene = sceneOf(layer)
      const g = scene?.getGroup(id) ?? scene?.getBone(id)?.rig
      if (!scene || !g?.bones?.length) continue
      return {
        layer,
        id: g.id,
        name: g.name,
        bones: g.bones.map((b) => ({ id: b.id, name: b.name, pose: poseValues(b.pose) as Record<ObjProp, number> })),
        rest: g.bones.map((b) => ({
          name: b.name,
          parent: g.bones!.find((p) => p.id === b.parent)?.name,
          head: new Vector3(b.head.x, -b.head.y, b.head.z),
          tail: new Vector3(b.tail.x, -b.tail.y, b.tail.z),
          ...(b.roll ? { roll: b.roll } : {})
        })),
        ik: g.bones.filter((b) => b.ik && b.ik.on !== false).map((b) => {
          const chain: string[] = []
          let cur: typeof b | undefined = b
          for (let i = 0; i < b.ik!.chain && cur; i++) {
            chain.push(cur.name)
            cur = g.bones!.find((p) => p.id === cur!.parent)
          }
          return { bone: b.id, chain }
        }),
        ikOff(ids) {
          sceneEdit(scene, `IK off on ${g.name.toLowerCase()}`, () => {
            scene.updateGroup(g.id, { bones: (scene.getGroup(g.id)?.bones ?? []).map((b) => (ids.includes(b.id) && b.ik ? { ...b, ik: { ...b.ik, on: false } } : b)) })
          })
        },
        setPose(values) {
          sceneEdit(scene, `Pose ${g.name.toLowerCase()}`, () => {
            const bones = (scene.getGroup(g.id)?.bones ?? []).map((b) => {
              let pose = b.pose
              for (const v of values) if (v.bone === b.id) pose = bonePose({ ...b, pose }, v.prop, v.v) ?? pose
              return pose === b.pose ? b : { ...b, pose }
            })
            scene.updateGroup(g.id, { bones })
          })
          scene.render()
        }
      }
    }
    return null
  })
  M.registerRigSource((layer, rig) => {
    const g = sceneOf(layer)?.getGroup(rig)
    if (!g?.bones) return null
    const out: Record<string, string> = {}
    for (const b of g.bones) out[b.name.toLowerCase()] = b.id
    return out
  })
  M.registerChannelSource('shape', {
    get(layer, ch) {
      if (ch.kind !== 'shape') return undefined
      return sceneOf(layer)?.getObject(ch.id)?.shapeKeys?.find((k) => k.id === ch.key)?.value
    },
    set(layer, ch, v) {
      if (ch.kind !== 'shape') return
      const scene = sceneOf(layer)
      const o = scene?.getObject(ch.id)
      if (!scene || !o?.shapeKeys) return
      const shapeKeys = o.shapeKeys.map((k) => (k.id === ch.key ? { ...k, value: Math.max(-1, Math.min(2, v)) } : k))
      sceneEdit(scene, 'Change shape key', () => scene.updateObject(ch.id, { shapeKeys }))
      scene.render()
    },
    def(layer, ch) {
      if (ch.kind !== 'shape') return null
      const o = sceneOf(layer)?.getObject(ch.id)
      const k = o?.shapeKeys?.find((x) => x.id === ch.key)
      return { label: `${o?.name ?? 'Object'} · ${k?.name ?? 'Shape key'}` }
    }
  })
  M.registerChannelSource('geo', {
    get(layer, ch) {
      const at = ch.kind === 'geo' && graphInput(layer, ch)
      return at ? asNumbers(at.port.kind, at.step.inputs?.[at.port.name] ?? at.port.default)[(ch.kind === 'geo' && ch.part) || 0] : undefined
    },
    set(layer, ch, v) {
      const at = ch.kind === 'geo' && graphInput(layer, ch)
      if (!at || ch.kind !== 'geo') return
      const to = ch.part === undefined ? v : [0, 1, 2].map((i) => (i === ch.part ? v : undefined))
      const inputs = { ...at.step.inputs, [ch.input]: withNumbers(at.port.kind, at.step.inputs?.[ch.input] ?? at.port.default, to) }
      sceneEdit(at.scene, `Change ${ch.input.toLowerCase()}`, () => patchStep(at.scene, ch.id, ch.step, { inputs }))
      at.scene.render()
    },
    def(layer, ch) {
      const at = ch.kind === 'geo' && graphInput(layer, ch)
      if (!at || ch.kind !== 'geo') return null
      const p = at.port, part = ch.part === undefined ? '' : ` ${(p.kind === 'color' ? ['red', 'green', 'blue'] : ['X', 'Y', 'Z'])[ch.part]}`
      const own = p.kind === 'color' || p.kind === 'bool' ? { min: 0, max: 1 } : { ...(p.min !== undefined ? { min: p.min } : {}), ...(p.max !== undefined ? { max: p.max } : {}) }
      return { label: `${at.object.name} · ${p.label ?? p.name}${part}`, step: p.step ?? (p.kind === 'int' || p.kind === 'bool' ? 1 : p.kind === 'color' ? 0.01 : 0.1), ...(p.kind === 'rotation' ? { unit: '°' } : {}), ...own }
    }
  })
  M.registerChannelSource('scene', {
    get(layer, ch) {
      if (ch.kind !== 'scene') return undefined
      const scene = sceneOf(layer)
      if (!scene) return undefined
      switch (ch.prop) {
        case 'light_direction': return scene.lighting.direction
        case 'light_intensity': return scene.lighting.intensity
        case 'camera_yaw': return scene.view.yaw
        case 'camera_pitch': return scene.view.pitch
        case 'camera': return scene.activeCameraNumber()
        default: return SCENE_DEFS[ch.prop].rest
      }
    },
    set(layer, ch, v) {
      if (ch.kind !== 'scene') return
      const scene = sceneOf(layer)
      if (!scene) return
      if (ch.prop === 'light_direction' || ch.prop === 'light_intensity') {
        const patch = ch.prop === 'light_direction' ? { direction: ((v % 360) + 360) % 360 } : { intensity: Math.max(0, Math.min(2, v)) }
        sceneEdit(scene, 'Change 3D lighting', () => scene.setLighting(patch))
      } else if (ch.prop === 'camera_yaw') scene.setView({ yaw: v })
      else if (ch.prop === 'camera_pitch') scene.setView({ pitch: v })
      else if (ch.prop === 'camera') scene.useCameraNumber(Math.round(v))
      scene.render()
    }
  })
}

const KEYED: ObjProp[] = ['x', 'y', 'z', 'rotation_x', 'rotation_y', 'rotation_z']

/**
 * After a 3D edit while the timeline is open: positions and turns of objects
 * whose channels are animated (or every change, with Auto-key on) become
 * keyframes at the playhead, so the handles work like they do in 2D.
 */
export function autoKeySceneEdit(scene: SceneLayer, before: ObjectData[], after: ObjectData[], groupsBefore: GroupData[] = [], groupsAfter: GroupData[] = []): void {
  if (editor.animTime === null || !M.useMotion.getState().open) return
  const layer = scene.layer
  const auto = M.useMotion.getState().autoKey
  const t = M.snapTime(M.useMotion.getState().time)
  const writes: M.KeyInput[] = []
  const starts: M.KeyInput[] = []
  const pairs: [string, (p: ObjProp) => number, (p: ObjProp) => number][] = []
  for (const o of after) {
    const was = before.find((b) => b.id === o.id)
    if (was) pairs.push([o.id, (p) => objValue(was, p), (p) => objValue(o, p)])
  }
  for (const g of groupsAfter) {
    const was = groupsBefore.find((b) => b.id === g.id)
    if (was) pairs.push([g.id, (p) => groupValue(was, p), (p) => groupValue(g, p)])
  }
  // Bones: their pose, scale included.
  const bonePairs: [string, (p: ObjProp) => number, (p: ObjProp) => number][] = []
  for (const g of groupsAfter) {
    const was = groupsBefore.find((b) => b.id === g.id)
    for (const b of g.bones ?? []) {
      const wb = was?.bones?.find((x) => x.id === b.id)
      if (wb && wb.pose !== b.pose) bonePairs.push([b.id, (p) => boneValue(wb, p), (p) => boneValue(b, p)])
    }
  }
  for (const [id, valueBefore, valueAfter] of [...pairs, ...bonePairs]) {
    for (const prop of bonePairs.some((x) => x[0] === id) ? [...KEYED, 'scale' as ObjProp] : KEYED) {
      const a = valueBefore(prop), b = valueAfter(prop)
      if (Math.abs(a - b) < 1e-6) continue
      const key = objKey(id, prop)
      const animated = M.isAnimated(layer, key)
      if (!animated && !auto) continue
      if (!animated && t > 1e-6) starts.push({ key, t: 0, v: a })
      writes.push({ key, t, v: b })
    }
  }
  if (!writes.length) return
  M.edit('Keyframe 3D object', () => {
    if (starts.length) M.addKeys(layer, starts)
    M.addKeys(layer, writes)
  })
}
