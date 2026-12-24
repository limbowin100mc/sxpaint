// Painting on a model by hand: the stroke is drawn flat with the 2D brushes,
// and lands on the model when the pointer lifts. The canvas and the 3D space
// both paint through this.

import type { PerspectiveCamera } from 'three'
import { Smoother, StrokeEngine, type StrokeStyle } from '../engine/brushes'
import { editor } from '../engine/editor'
import { ui } from '../state/store'
import { paintObject } from './paint-ops'
import type { SceneLayer } from './scene-layer'
import { selectNode, selectedNodeId, threeState } from './state'

/** What the stroke is drawn on: how big, drawn pixels to a pointer's pixel, and what it is seen through (default: the scene's camera). */
export interface PaintSurface {
  width: number
  height: number
  scale: number
  camera?: PerspectiveCamera
}

interface PaintStroke {
  scene: SceneLayer
  object: string
  on: PaintSurface
  style: StrokeStyle
  smoother: Smoother
  preview: HTMLCanvasElement
  erase: boolean
  last: { x: number; y: number; p: number }
}

type Press = { x: number; y: number; pressure: number; button: number }

export class ObjectPainter {
  /** The stroke on show: being drawn, or on its way onto the model. */
  stroke: PaintStroke | null = null
  private engine: StrokeEngine | null = null
  /** Strokes waiting for the one before them to land. */
  private landing: Promise<void> = Promise.resolve()

  /** Starts a stroke on the object under the pointer. */
  begin(scene: SceneLayer | null, e: Press, on: PaintSurface): boolean {
    // In the 3D space the mode was turned on for one object, and stays with it.
    const hit = scene?.lens ? selectedNodeId() : scene?.pick(e.x, e.y)
    if (!scene || !hit) {
      ui().toast('Press on a 3D object to paint on it.')
      return false
    }
    if (scene.isLocked(hit)) {
      ui().toast('That object is locked.')
      return false
    }
    if (threeState().selectedId !== hit) selectNode(hit)
    const s = ui(), b = s.options.brush, k = on.scale
    const erase = threeState().paintErase || e.button === 2
    const color = erase ? { r: 128, g: 128, b: 128, a: 1 } : s.primary
    const style: StrokeStyle = { kind: b.type, color, size: b.size * k, hardness: b.hardness, opacity: b.opacity * color.a, pressureSize: b.pressureSize, pressureOpacity: b.pressureOpacity }
    if (!this.engine) this.engine = new StrokeEngine(on.width, on.height)
    else this.engine.resize(on.width, on.height)
    const preview = document.createElement('canvas')
    preview.width = on.width
    preview.height = on.height
    const smoother = new Smoother(b.smoothing), first = { x: e.x * k, y: e.y * k, p: e.pressure }
    this.engine.begin(style, smoother.push(first))
    this.stroke = { scene, object: hit, on, style, smoother, preview, erase, last: first }
    editor.invalidateOverlay()
    return true
  }

  move(e: Press): void {
    const st = this.stroke
    if (!st) return
    st.last = { x: e.x * st.on.scale, y: e.y * st.on.scale, p: e.pressure }
    this.engine!.add(st.smoother.push(st.last))
    const ctx = st.preview.getContext('2d')!
    ctx.clearRect(0, 0, st.preview.width, st.preview.height)
    this.engine!.composite(ctx, st.style, null)
    editor.invalidateOverlay()
  }

  /** Lets the stroke go: it lands in its turn, each on the picture the last one left. */
  finish(): void {
    const st = this.stroke
    if (!st) return
    this.engine!.add(st.last)
    this.engine!.end()
    const canvas = document.createElement('canvas')
    canvas.width = st.on.width
    canvas.height = st.on.height
    this.engine!.composite(canvas.getContext('2d')!, st.style, null)
    const target = threeState().paintLayer ?? undefined
    const label = st.erase ? 'Erase paint on 3D' : 'Paint on 3D'
    this.landing = this.landing.then(async () => {
      try {
        const known = target && st.scene.getObject(st.object)?.paint?.layers.some((l) => l.id === target)
        const out = await paintObject(st.scene, st.object, { target: known ? target : undefined, strokes: [{ canvas, erase: st.erase, camera: st.on.camera }] }, label)
        if (out.unwrap?.unwrapped) ui().toast(`${st.scene.getObject(st.object)?.name ?? 'The object'} was unwrapped for painting.`)
        if (out.painted) threeState().set({ paintLayer: out.painted.id })
      } catch (err) {
        ui().toast(err instanceof Error ? err.message : String(err), 'error')
      } finally {
        if (this.stroke === st) this.stroke = null
        editor.invalidateOverlay()
      }
    })
  }

  /** Lets go of a stroke without painting it. */
  drop(): void {
    if (!this.stroke) return
    this.engine?.end()
    this.stroke = null
    editor.invalidateOverlay()
  }
}
