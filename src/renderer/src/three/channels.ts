// Connects 3D layers to Motion: how 3D object, light and camera channels read
// their resting values, how a static change is applied, and auto-keying of
// edits made with the 3D handles while the timeline is open.

import { editor } from '../engine/editor'
import type { Layer } from '../engine/layer'
import { OBJ_DEFS, SCENE_DEFS, objKey, type ObjProp } from '../motion/model'
import * as M from '../motion/motion'
import { isSceneLayer, type SceneLayer } from './scene-layer'
import { sceneEdit } from './state'
import type { GroupData, ObjectData } from './types'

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
      return g ? groupValue(g, ch.prop) : undefined
    },
    set(layer, ch, v) {
      if (ch.kind !== 'obj') return
      const scene = sceneOf(layer)
      if (!scene) return
      const o = scene.getObject(ch.id)
      if (o) {
        const patch = objPatch(o, ch.prop, v)
        if (patch) sceneEdit(scene, 'Edit 3D object', () => scene.updateObject(ch.id, patch))
      } else {
        const g = scene.getGroup(ch.id)
        const patch = g && groupPatch(g, ch.prop, v)
        if (patch) sceneEdit(scene, 'Edit 3D group', () => scene.updateGroup(ch.id, patch))
      }
      scene.render()
    },
    def(layer, ch) {
      if (ch.kind !== 'obj') return null
      const scene = sceneOf(layer)
      const name = scene?.getObject(ch.id)?.name ?? scene?.getGroup(ch.id)?.name ?? 'Object'
      return { label: `${name} · ${OBJ_DEFS[ch.prop].label}` }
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
  for (const [id, valueBefore, valueAfter] of pairs) {
    for (const prop of KEYED) {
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
