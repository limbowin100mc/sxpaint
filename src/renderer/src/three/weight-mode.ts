// Weight painting: a brush that gives a bone more or less of a skinned
// object, over a heat picture of what the bone holds now (blue none, red
// all). The picture is drawn over the view; the document never shows it. The
// brush works on the model as posed, so bend a joint and paint what looks wrong.

import { Vector3 } from 'three'
import { editor, type ToolPointer } from '../engine/editor'
import { ui } from '../state/store'
import { dabWeights, smoothWeights } from './body-weights'
import { addData, getData } from './data-store'
import { screenZoom, toScreen } from './lens'
import { boneAt } from './pose-mode'
import { WEIGHT_STRIDE } from './rig'
import type { SceneLayer } from './scene-layer'
import { activeScene, commitSceneEdit, selectNode, threeState } from './state'

interface Stroke {
  scene: SceneLayer
  id: string
  before: string
  weights: Float32Array
  bones: string[]
  bone: number
  /** Drawn points in the world, as posed when the stroke began. */
  points: Float32Array
  index: ArrayLike<number> | null
  subtract: boolean
  smooth: boolean
  last: Vector3 | null
  changed: boolean
}

let stroke: Stroke | null = null
let brushAt: { x: number; y: number; r: number } | null = null
let heat: { key: string; canvas: HTMLCanvasElement | null } | null = null

/** Blue through green and yellow to red. */
function ramp(w: number, out: Float32Array, i: number): void {
  const stops = [[0.08, 0.12, 0.5], [0.05, 0.5, 0.75], [0.15, 0.7, 0.25], [0.95, 0.8, 0.1], [0.85, 0.12, 0.08]]
  const t = Math.max(0, Math.min(1, w)) * 4
  const k = Math.min(3, Math.floor(t)), f = t - k
  for (let c = 0; c < 3; c++) out[i * 3 + c] = stops[k][c] + (stops[k + 1][c] - stops[k][c]) * f
}

/** The object weights are painted on: the selected one, if it is skinned. */
function subject(scene: SceneLayer): string | null {
  const id = threeState().selectedId
  return id && scene.getObject(id)?.skin ? id : null
}

/** The bone painted: the one picked, if it moves this object's rig, else the one that holds most of the object. */
function boneFor(scene: SceneLayer, id: string): string | null {
  const skin = scene.getObject(id)?.skin
  const bones = skin && scene.getGroup(skin.rig)?.bones
  if (!skin || !bones) return null
  const picked = threeState().poseBone
  if (picked && bones.some((b) => b.id === picked && b.deform !== false)) return picked
  const w = getData(skin.weights)
  if (!w) return null
  const sum = new Map<number, number>()
  for (let i = 0; i < w.length; i += WEIGHT_STRIDE) for (let k = 0; k < 4; k++) sum.set(w[i + k], (sum.get(w[i + k]) ?? 0) + w[i + 4 + k])
  const best = [...sum].sort((a, b) => b[1] - a[1])[0]
  return best ? skin.bones[best[0]] ?? null : null
}

function heatOf(scene: SceneLayer, id: string, bone: string): HTMLCanvasElement | null {
  const live = stroke?.scene === scene && stroke.id === id ? stroke : null
  const skin = scene.getObject(id)!.skin!
  const key = live ? '' : `${id}|${bone}|${skin.weights}|${scene.drawKey()}`
  if (heat && key && heat.key === key) return heat.canvas
  const w = live?.weights ?? getData(skin.weights)
  const b = (live?.bones ?? skin.bones).indexOf(bone)
  if (!w) return null
  const n = w.length / WEIGHT_STRIDE
  const colors = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    let s = 0
    for (let k = 0; k < 4; k++) if (w[i * WEIGHT_STRIDE + k] === b) s += w[i * WEIGHT_STRIDE + 4 + k]
    ramp(s, colors, i)
  }
  heat = { key, canvas: scene.pointColorPicture(id, colors, heat?.canvas ?? undefined) }
  return heat.canvas
}

function dab(e: ToolPointer): void {
  const s = stroke
  if (!s) return
  const hit = s.scene.surfaceHit(s.id, e.x, e.y)
  if (!hit) return
  const t = threeState().sculpt
  const r = t.radius * (s.scene.lens?.scale(hit) ?? 1 / Math.max(0.05, s.scene.view.zoom ?? 1))
  // Dabs a quarter of the brush apart, so a slow hand doesn't pile them up.
  if (s.last && s.last.distanceTo(hit) < r * 0.25) return
  s.last = hit
  const n = s.points.length / 3
  const amount = new Float32Array(n)
  const strength = Math.max(0.01, t.strength * (e.pressure || 1)) * (s.smooth ? 1 : 0.35)
  let any = false
  for (let i = 0; i < n; i++) {
    const d = Math.hypot(s.points[i * 3] - hit.x, s.points[i * 3 + 1] - hit.y, s.points[i * 3 + 2] - hit.z) / r
    if (d >= 1) continue
    amount[i] = strength * (1 - d * d) ** 2
    any = true
  }
  if (!any) return
  if (s.smooth) s.weights = smoothWeights(s.weights, s.points, s.index, 3, amount)
  else dabWeights(s.weights, s.bone, amount, s.subtract ? 'subtract' : 'add')
  s.changed = true
}

export const weightMode = {
  active: (): boolean => stroke !== null,

  down(e: ToolPointer): void {
    const scene = activeScene()
    if (!scene) return
    // Ctrl-click picks the bone to paint.
    if (e.ctrl) {
      const b = boneAt(scene, e.sx, e.sy)
      if (b) {
        if (scene.getBone(b)?.bone.deform === false) ui().toast('That bone is a control: it moves other bones, not the model.')
        else threeState().set({ poseBone: b })
      }
      editor.invalidateOverlay()
      return
    }
    const hit = scene.pick(e.x, e.y)
    let id = subject(scene)
    if (hit && hit !== id && !(id && scene.surfaceHit(id, e.x, e.y))) {
      if (!scene.getObject(hit)?.skin) {
        ui().toast('That object has no weights yet: bind it to a rig first.')
        return
      }
      selectNode(hit)
      editor.invalidateOverlay()
      return
    }
    id ??= hit
    if (!id) {
      ui().toast('Press on an object that is bound to a rig.')
      return
    }
    const o = scene.getObject(id)!
    if (scene.isLocked(id)) {
      ui().toast('That object is locked.')
      return
    }
    const w = getData(o.skin!.weights)
    const points = scene.worldPoints(id)
    const bone = boneFor(scene, id)
    if (!w || !points || !bone || w.length !== (points.length / 3) * WEIGHT_STRIDE) {
      ui().toast('This object changed since it was bound: bind it to its rig again.')
      return
    }
    const bones = [...o.skin!.bones]
    if (!bones.includes(bone)) bones.push(bone)
    const t = threeState().sculpt
    stroke = {
      scene, id, before: scene.snapshot(), weights: Float32Array.from(w), bones, bone: bones.indexOf(bone), points, index: scene.skinIndex(id),
      subtract: t.invert !== (e.button === 2 || e.alt), smooth: e.shift, last: null, changed: false
    }
    dab(e)
    editor.invalidateOverlay()
  },

  move(e: ToolPointer): void {
    brushAt = { x: e.x, y: e.y, r: threeState().sculpt.radius }
    dab(e)
    editor.invalidateOverlay()
  },

  hover(e: ToolPointer): void {
    brushAt = { x: e.x, y: e.y, r: threeState().sculpt.radius }
    editor.invalidateOverlay()
  },

  up(): void {
    const s = stroke
    stroke = null
    if (!s) return
    const o = s.scene.getObject(s.id)
    if (s.changed && o?.skin) {
      s.scene.updateObject(s.id, { skin: { ...o.skin, bones: s.bones, weights: addData(s.weights) } })
      if (!s.scene.inSpace) s.scene.render()
      commitSceneEdit(s.scene, s.smooth ? 'Smooth weights' : 'Paint weights', s.before)
    }
    editor.invalidateOverlay()
  },

  cancel(): boolean {
    if (!stroke) return false
    stroke = null
    editor.invalidateOverlay()
    return true
  },

  overlay(ctx: CanvasRenderingContext2D): void {
    const scene = activeScene()
    if (!scene) return
    const id = subject(scene)
    const bone = id && boneFor(scene, id)
    if (id && bone) {
      const pic = heatOf(scene, id, bone)
      if (pic) {
        const o = toScreen(scene, 0, 0)
        const z = screenZoom(scene), on = scene.lens ?? scene
        ctx.save()
        ctx.globalAlpha = 0.9
        ctx.drawImage(pic, o.x, o.y, on.width * z, on.height * z)
        ctx.restore()
      }
    }
    if (brushAt && !scene.lens) {
      const s = editor.docToScreen(brushAt.x, brushAt.y)
      const r = brushAt.r * editor.view.zoom
      ctx.save()
      for (const [w, c, d] of [[1.5, 'rgba(0,0,0,0.5)', 1], [1.5, threeState().sculpt.invert ? 'rgba(120,190,255,0.95)' : 'rgba(255,255,255,0.95)', 0]] as const) {
        ctx.lineWidth = w
        ctx.strokeStyle = c
        ctx.beginPath()
        ctx.arc(s.x, s.y, r + d, 0, Math.PI * 2)
        ctx.stroke()
      }
      ctx.restore()
    }
  }
}
