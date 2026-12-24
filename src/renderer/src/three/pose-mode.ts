// Pose mode: the rig's bones drawn over the view, picked by a click and
// turned by dragging (about the head, in the view's plane). Shift-drag, and a
// plain drag on an IK control, moves the bone instead. A drop is one undo
// step, and with the timeline open it keys like any other 3D edit.

import { Matrix3, Matrix4, Quaternion, Vector3 } from 'three'
import { editor, type ToolPointer } from '../engine/editor'
import { toScreen } from './lens'
import { poseFromLocal, poseValues } from './rig'
import type { SceneLayer } from './scene-layer'
import { activeScene, commitSceneEdit, threeState } from './state'
import type { BonePose } from './types'

interface Drawn {
  id: string
  rig: string
  head: { x: number; y: number }
  tail: { x: number; y: number }
  deform: boolean
  ik: boolean
}

interface Drag {
  scene: SceneLayer
  id: string
  move: boolean
  start: ToolPointer
  before: string
  world: Matrix4
  parentWorld: Matrix4
  head: Vector3
  headScreen: { x: number; y: number }
  pose: BonePose | undefined
  changed: boolean
}

let drag: Drag | null = null

/** The bones to draw: every rig in pose mode, else rigs set to show their bones. */
function drawnBones(scene: SceneLayer, all: boolean): Drawn[] {
  const out: Drawn[] = []
  for (const g of scene.groups) {
    if (!g.bones?.length || (!all && !g.showBones)) continue
    for (const b of g.bones) {
      const j = scene.boneJoints(b.id)
      if (!j) continue
      out.push({ id: b.id, rig: g.id, head: toScreen(scene, j.head.x, j.head.y), tail: toScreen(scene, j.tail.x, j.tail.y), deform: b.deform !== false, ik: !!b.ik || g.bones.some((o) => o.ik?.target === b.id || o.ik?.pole === b.id) })
    }
  }
  return out
}

/** Distance to a bone's segment, and how far along it the nearest point is (0 at the head). */
function segDist(px: number, py: number, a: { x: number; y: number }, b: { x: number; y: number }): { d: number; t: number } {
  const dx = b.x - a.x, dy = b.y - a.y
  const l = dx * dx + dy * dy
  const t = l > 1e-9 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l)) : 0
  return { d: Math.hypot(px - (a.x + dx * t), py - (a.y + dy * t)), t }
}

/** The bone under a screen point: the nearest within a few pixels, controls first. */
export function boneAt(scene: SceneLayer, sx: number, sy: number): string | null {
  let best: string | null = null, bestD = 9
  for (const b of drawnBones(scene, true)) {
    // Controls are drawn as rings at their head; they win over bones beneath them. At a
    // joint, the bone that ends there wins over the one that starts there: a press on
    // the elbow takes the upper arm, as grabbing a limb by its end does.
    let d: number
    if (b.deform) {
      const s = segDist(sx, sy, b.head, b.tail)
      d = s.d + (s.t < 0.1 ? 3 : 0)
    } else d = Math.hypot(sx - b.head.x, sy - b.head.y) - 6
    if (d < bestD) {
      bestD = d
      best = b.id
    }
  }
  return best
}

export const poseMode = {
  active: (): boolean => drag !== null,

  down(e: ToolPointer): boolean {
    const scene = activeScene()
    if (!scene) return false
    const id = boneAt(scene, e.sx, e.sy)
    threeState().set({ poseBone: id })
    editor.invalidateOverlay()
    if (id) this.take(scene, id, e, e.shift)
    return true
  },

  /** Picks a bone up: it follows the pointer from here on. */
  take(scene: SceneLayer, id: string, e: ToolPointer, move: boolean): boolean {
    const found = scene.getBone(id)
    const f = scene.boneFrame(id)
    if (!found || !f) return false
    // boneJoints brings the world matrices up to date.
    const j = scene.boneJoints(id)
    if (!j) return false
    const world = f.node.matrixWorld.clone()
    const head = new Vector3().setFromMatrixPosition(world)
    const control = found.bone.deform === false
    drag = {
      scene, id, start: e,
      move: move || control,
      before: scene.snapshot(),
      world,
      parentWorld: f.node.parent ? f.node.parent.matrixWorld.clone() : new Matrix4(),
      head,
      headScreen: toScreen(scene, j.head.x, j.head.y),
      pose: found.bone.pose,
      changed: false
    }
    return true
  },

  move(e: ToolPointer): void {
    const d = drag
    if (!d) return
    const found = d.scene.getBone(d.id)
    const f = d.scene.boneFrame(d.id)
    if (!found || !f) return
    let pose: BonePose
    if (d.move) {
      // Canvas pixels, as a bone's position is.
      const v = poseValues(d.pose), by = new Vector3(e.x - d.start.x, e.y - d.start.y, 0), lens = d.scene.lens
      if (lens) {
        // Under the pointer, as far away as the bone is; then in the rig's own frame, y down.
        const k = lens.scale(d.head), rig = d.scene.rigFrame(found.rig.id)
        by.copy(lens.right.clone().multiplyScalar(by.x * k).addScaledVector(lens.up, -by.y * k))
        if (rig) by.applyMatrix3(new Matrix3().setFromMatrix4(rig.invert()))
        by.y *= -1
      }
      pose = { ...d.pose, position: { x: round(v.x + by.x), y: round(v.y + by.y), z: round(v.z + by.z) } }
    } else {
      const a0 = Math.atan2(d.start.sy - d.headScreen.y, d.start.sx - d.headScreen.x)
      const a1 = Math.atan2(e.sy - d.headScreen.y, e.sx - d.headScreen.x)
      let delta = a1 - a0
      // Ctrl snaps the turn to 15°.
      if (e.ctrl) delta = Math.round(delta / (Math.PI / 12)) * (Math.PI / 12)
      // Screen angles grow clockwise; a turn about the axis toward the viewer goes the other way.
      const q = new Quaternion().setFromAxisAngle(d.scene.viewAxis(), -delta)
      const turn = new Matrix4().makeTranslation(d.head.x, d.head.y, d.head.z).multiply(new Matrix4().makeRotationFromQuaternion(q)).multiply(new Matrix4().makeTranslation(-d.head.x, -d.head.y, -d.head.z))
      const local = d.parentWorld.clone().invert().multiply(turn.multiply(d.world))
      const v = poseFromLocal(local, f.rest, f.parentRest)
      pose = {
        ...d.pose,
        rotation: { x: v.rotation_x, y: v.rotation_y, z: v.rotation_z }
      }
    }
    d.changed = true
    d.scene.updateBone(d.id, { pose })
    if (d.scene.inSpace) d.scene.requestRender()
    else d.scene.render()
    editor.invalidateOverlay()
  },

  up(): void {
    const d = drag
    drag = null
    if (!d) return
    if (d.changed) commitSceneEdit(d.scene, d.move ? 'Move bone' : 'Turn bone', d.before)
    editor.invalidateOverlay()
  },

  cancel(): boolean {
    const d = drag
    if (!d) return false
    drag = null
    d.scene.load(d.before)
    editor.invalidateOverlay()
    return true
  },

  overlay(ctx: CanvasRenderingContext2D, all: boolean): void {
    const scene = activeScene()
    if (!scene) return
    const bones = drawnBones(scene, all)
    if (!bones.length) return
    const sel = threeState().poseBone
    const theme = editor.theme
    ctx.save()
    ctx.lineJoin = 'round'
    for (const b of bones) {
      const on = b.id === sel
      if (!b.deform) {
        // A control: a ring at its head.
        ctx.beginPath()
        ctx.arc(b.head.x, b.head.y, 6, 0, Math.PI * 2)
        ctx.lineWidth = 3
        ctx.strokeStyle = 'rgba(0,0,0,0.5)'
        ctx.stroke()
        ctx.lineWidth = 1.5
        ctx.strokeStyle = on ? theme.handleFill : b.ik ? '#f2b544' : '#ffffff'
        ctx.stroke()
        continue
      }
      const dx = b.tail.x - b.head.x, dy = b.tail.y - b.head.y
      const len = Math.hypot(dx, dy)
      if (len < 1) continue
      const ux = dx / len, uy = dy / len
      // An octahedral bone seen from the side: widest a fifth of the way along.
      const w = Math.min(9, Math.max(3, len * 0.12))
      const mx = b.head.x + dx * 0.2, my = b.head.y + dy * 0.2
      ctx.beginPath()
      ctx.moveTo(b.head.x, b.head.y)
      ctx.lineTo(mx - uy * w, my + ux * w)
      ctx.lineTo(b.tail.x, b.tail.y)
      ctx.lineTo(mx + uy * w, my - ux * w)
      ctx.closePath()
      ctx.fillStyle = on ? 'rgba(80,160,255,0.55)' : 'rgba(255,255,255,0.35)'
      ctx.fill()
      ctx.lineWidth = 2.5
      ctx.strokeStyle = 'rgba(0,0,0,0.45)'
      ctx.stroke()
      ctx.lineWidth = 1
      ctx.strokeStyle = on ? theme.handleFill : 'rgba(255,255,255,0.95)'
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(b.head.x, b.head.y, Math.max(2, w * 0.35), 0, Math.PI * 2)
      ctx.fillStyle = on ? theme.handleFill : '#ffffff'
      ctx.fill()
    }
    ctx.restore()
  }
}

const round = (n: number): number => Math.round(n * 100) / 100
