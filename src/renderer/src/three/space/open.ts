// Opening the 3D space, what it starts with, and adding things to it.

import { Vector3 } from 'three'
import { editor } from '../../engine/editor'
import { newId } from '../../engine/geom'
import { ui } from '../../state/store'
import { meshModes } from '../mesh-tool'
import { makePrimitive, naturalSize, objectName } from '../objects'
import { isSceneLayer, SceneLayer } from '../scene-layer'
import { activeScene, sceneEdit, selectNode, threeState } from '../state'
import { SHAPE_LABELS, type LightKind, type PrimitiveShape } from '../types'
import { keepView, liveSpace } from './engine'
import { startFly } from './fly'
import { spaceState } from './state'
import { closeEditors } from './tabs'

/** The power that lights well from `away` pixels off, whatever the canvas's size. */
const bright = (s: SceneLayer, away: number, k = 0.28): number => +(k * (away / s.baseDistance) ** 2).toPrecision(3)

const UPRIGHT = { x: 0, y: 0, z: 0 }

/** A new 3D layer with a cube on the floor, a light and the camera looking at it. */
export function startScene(): SceneLayer {
  const w = editor.width, h = editor.height, size = Math.round(Math.min(w, h) * 0.3)
  let cube = ''
  const layer = editor.addLayer({
    kind: '3d',
    scene: (l) => {
      const s = new SceneLayer(l)
      const o = makePrimitive(null, 'cube', { x: w / 2, y: h / 2 }, { w: size, h: size, d: size }, { color: '#c9c9c9', finish: 'matte', rotation: { ...UPRIGHT } })
      o.name = 'Cube'
      o.sharp = true
      cube = o.id
      s.addObject(o)
      s.addLight({
        id: newId('light'), name: 'Light', kind: 'point', position: { x: w / 2 + size * 2.1, y: h / 2 - size * 2.5, z: size * 0.7 }, target: { x: w / 2, y: h / 2, z: 0 },
        color: '#ffffff', power: bright(s, size * 3.3), radius: Math.round(size * 0.15), width: size, height: size, angle: 50, blend: 0.35, shadows: true
      })
      s.setView({ yaw: 52, pitch: 20, zoom: 1.2 })
      return s
    }
  })
  selectNode(cube)
  const f = startFly()
  Object.assign(f, { dist: size * 7.6, yaw: 0.34, pitch: 0.47 })
  keepView(layer.scene as SceneLayer, f, -size / 2)
  return layer.scene as SceneLayer
}

/** Shows the 3D space: the active 3D layer, else the topmost, else a new one to start from. */
export function openSpace(): void {
  if (spaceState().open) return
  if (!activeScene()) {
    const layer = [...editor.layers].reverse().find((l) => l.kind === '3d' && isSceneLayer(l.scene))
    if (layer) editor.setActiveLayer(layer.id)
    else startScene()
  }
  editor.setTool('3d')
  ui().set({ view3d: false })
  threeState().set({ mode: 'select' })
  const s = spaceState()
  s.set({ open: true, tab: 'layout', look: s.looks.layout ?? s.look, waiting: false, status: '', light: '', walking: false })
}

export function closeSpace(): void {
  const s = spaceState()
  if (!s.open) return
  liveSpace()?.dropJob()
  meshModes.cancel()
  threeState().set({ mode: 'select' })
  if (s.tab === 'shading' || s.tab === 'nodes') closeEditors()
  s.set({ open: false, looks: { ...s.looks, [s.tab]: s.look }, waiting: false, status: '', light: '', walking: false })
  editor.invalidate()
  editor.invalidateOverlay()
}

export const toggleSpace = (): void => (spaceState().open ? closeSpace() : openSpace())

/** Where new things go: on the floor under what is being looked at. */
function spot(): { at: Vector3; base: number } {
  const s = liveSpace(), near = s ? s.fly.dist : 900
  const base = near > 250 && near < 6000 ? 200 : 10 ** Math.round(Math.log10(Math.max(1e-2, near * 0.25)))
  return { at: s ? new Vector3(s.fly.focus.x, s.floor, s.fly.focus.z) : new Vector3(), base }
}

export function addShape(shape: PrimitiveShape): void {
  const scene = activeScene()
  if (!scene) return
  const { at, base } = spot(), size = naturalSize(shape, base), flat = shape === 'plane'
  const p = scene.worldToDocPoint(at.add(new Vector3(0, flat ? 0 : size.h / 2, 0)))
  const o = makePrimitive(scene, shape, p, size, { color: '#c9c9c9', finish: 'matte', z: p.z, rotation: flat ? { x: -Math.PI / 2, y: 0, z: 0 } : { ...UPRIGHT } })
  o.name = objectName(scene, shape)
  if (shape === 'cube') o.sharp = true
  sceneEdit(scene, `Add ${SHAPE_LABELS[shape].toLowerCase()}`, () => scene.addObject(o))
  selectNode(o.id)
}

export function addSpaceLight(kind: LightKind, label: string): void {
  const scene = activeScene()
  if (!scene) return
  const { at, base } = spot(), aim = scene.worldToDocPoint(at.clone().add(new Vector3(0, base / 2, 0))), from = scene.worldToDocPoint(at.clone().add(new Vector3(base * 1.2, base * 2.6, base * 1.6)))
  const id = newId('light')
  sceneEdit(scene, `Add ${label.toLowerCase()} light`, () => scene.addLight({
    id, name: `${label} light ${scene.lights.filter((l) => l.kind === kind).length + 1}`, kind, position: from, target: aim, color: '#ffffff', power: kind === 'sun' ? 0.6 : bright(scene, base * 3.3),
    radius: kind === 'sun' ? 2 : Math.max(1, Math.round(base * 0.12)), width: Math.max(1, base), height: Math.max(1, base), angle: 50, blend: 0.35, shadows: true
  }))
  selectNode(id)
}
