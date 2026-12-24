// What the pointer and the keys do in the 3D space when a mode other than
// moving whole objects is on: editing a shape, sculpting, painting, weights
// and posing. The work itself is the canvas tools' own, seen through a lens
// (lens.ts) in place of the scene's camera.

import { Box3, Ray, Vector3 } from 'three'
import { editor, type ToolPointer } from '../../engine/editor'
import { ui } from '../../state/store'
import { runEdits } from '../edit-ops'
import type { Lens } from '../lens'
import { localRay, objectPoly } from '../mesh-edit'
import { meshModes } from '../mesh-tool'
import { ObjectPainter } from '../paint-stroke'
import { faceCount, faceStarts } from '../poly'
import { poseMode } from '../pose-mode'
import { getRenderer } from '../renderer'
import { selectNode, selectedNodeId, threeState, type ThreeMode } from '../state'
import { weightMode } from '../weight-mode'
import type { Space } from './engine'
import { flyAxes, flyProject, flyRay, flyScale } from './fly'
import { typedNumber, type MoveState } from './move'
import { pickedMiddle, startWork, workLabel, workOps, type ShapeKind, type ShapeWork } from './shape-job'
import { spaceState } from './state'
import { setSpaceMode, stepTab, toggleMode } from './tabs'
import { Wires } from './wires'

type At = { x: number; y: number }

/** The mode that is on; the canvas's ways to add things mean moving objects here. */
export const modeNow = (): ThreeMode => {
  const m = threeState().mode
  return m === 'insert' || m === 'doodle' ? 'select' : m
}

const BRUSHES: ThreeMode[] = ['sculpt', 'paint', 'weights']

/** The size or strength of the brush, changed with F and the pointer. */
interface Tune {
  what: 'size' | 'strength'
  at: At
  was: number
  now: number
  typed: string
}

/** Strength 1 is this far from where F was pressed. */
const FULL = 100

export class SpaceModes {
  private painter = new ObjectPainter()
  private wires = new Wires()
  /** The stroke or pose drag a button holds. */
  private held: ThreeMode | null = null
  /** A bone turned or moved with R or G: follows the pointer until a click. */
  private grabbed = false
  private tune: Tune | null = null
  /** Where paint can land: the shape of the object being painted, as the view had it when the stroke began. */
  private coat: { key: string; mask: HTMLCanvasElement | null; mix: HTMLCanvasElement } | null = null
  private ops: Parameters<typeof runEdits>[1] = []

  constructor(private sp: Space) {}

  dispose(): void {
    this.cancel()
    this.wires.dispose()
  }

  // ── Through the view ────────────────────────────────────────────────────

  lens(): Lens {
    const { fly: f, w, h, dpr } = this.sp, { right, up, ahead } = flyAxes(f)
    return {
      width: w, height: h, dpr, right, up, toward: ahead.clone().negate(),
      key: [f.focus.x, f.focus.y, f.focus.z, f.dist, f.yaw, f.pitch, f.fov, f.ortho, w, h, dpr].join(),
      ray: (x, y) => {
        const r = flyRay(f, x, y, w, h)
        return new Ray(r.from, r.dir)
      },
      project: (p) => flyProject(f, p, w, h),
      hit: (x, y) => this.sp.pickAt(x, y),
      scale: (at) => flyScale(f, h, Math.max(1e-6, f.ortho ? f.dist : flyProject(f, at, w, h).depth)),
      camera: () => this.sp.eye()
    }
  }

  private thru<T>(fn: () => T): T | undefined {
    return this.sp.scene?.through(this.lens(), fn)
  }

  private point(e: PointerEvent | KeyboardEvent, p: At, button = 0): ToolPointer {
    const pen = 'pointerType' in e && e.pointerType === 'pen'
    return {
      x: p.x, y: p.y, sx: p.x, sy: p.y, pressure: pen ? e.pressure || 0.5 : 1, button, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey || e.metaKey,
      pointerType: 'pointerType' in e ? e.pointerType : 'mouse', time: e.timeStamp
    }
  }

  private brushSize(): number {
    return modeNow() === 'paint' ? ui().options.brush.size / 2 : threeState().sculpt.radius
  }

  // ── The pointer ─────────────────────────────────────────────────────────

  /** True when the mode used the press. */
  down(e: PointerEvent, p: At): boolean {
    if (this.tune) {
      this.endTune(e.button === 0)
      return true
    }
    if (this.grabbed) {
      this.letGo(e.button === 0)
      return true
    }
    const m = modeNow()
    if (m === 'select' || m === 'edit' || (e.button !== 0 && (e.button !== 2 || m === 'pose'))) return false
    const t = this.point(e, p, e.button)
    // Alt turns the view here, so Ctrl is what turns a brush round.
    if (m === 'sculpt') t.alt = t.ctrl
    if (m === 'sculpt' && this.tooCoarse()) this.finer(t)
    else if (m === 'paint') this.held = this.paint(t) ? m : null
    else {
      this.thru(() => (m === 'sculpt' ? meshModes.sculptDown(t) : m === 'weights' ? weightMode.down(t) : poseMode.down(t)))
      this.held = m
    }
    this.sp.ask('marks')
    return true
  }

  /** Faces a brush needs at least, or there is nothing under it to push. */
  private tooCoarse(): boolean {
    const s = this.sp.scene, id = selectedNodeId(), o = id && s?.getObject(id)
    if (!s || !o || o.locked || o.multires || threeState().sculpt.detail > 0 || threeState().sculptKey) return false
    try {
      return faceCount(objectPoly(s, o).mesh) < 400
    } catch {
      return false
    }
  }

  /** The object gets enough points first, keeping its shape, and the stroke begins where it was pressed. */
  private finer(t: ToolPointer): void {
    const s = this.sp.scene!, o = s.getObject(selectedNodeId()!)!, faces = faceCount(objectPoly(s, o).mesh), levels = Math.ceil(Math.log(6000 / faces) / Math.log(4))
    this.held = 'sculpt'
    void meshModes.run(s, o.id, [{ op: 'subdivide', levels: Math.min(4, levels), smooth: false }, ...(levels > 4 ? [{ op: 'subdivide', levels: levels - 4, smooth: false } as const] : [])], `Points to sculpt on ${o.name}`).then((ok) => {
      if (!ok) return void (this.held = null)
      ui().toast(`${o.name} had only ${faces} faces, so it got more to sculpt.`)
      if (this.held === 'sculpt') this.thru(() => meshModes.sculptDown(t))
      this.sp.ask('scene')
    })
  }

  /** True when the pointer is at work, so the space does nothing else with it. */
  moved(e: PointerEvent, p: At): boolean {
    if (this.tune) {
      this.tuneTo(this.tune.what === 'size' ? Math.hypot(p.x - this.tune.at.x, p.y - this.tune.at.y) : Math.hypot(p.x - this.tune.at.x, p.y - this.tune.at.y) / FULL)
      return true
    }
    if (this.grabbed) {
      this.thru(() => poseMode.move(this.point(e, p)))
      return true
    }
    const m = this.held
    if (!m) {
      if (BRUSHES.includes(modeNow())) this.sp.ask('marks')
      return false
    }
    // Every place the pointer went since the last picture, so a quick stroke stays round.
    const b = this.sp.marks.getBoundingClientRect(), all = m === 'sculpt' || m === 'paint' ? e.getCoalescedEvents?.() ?? [] : []
    const way = all.length ? all.map((c) => this.point(c, { x: c.clientX - b.left, y: c.clientY - b.top })) : [this.point(e, p)]
    if (m === 'paint') for (const t of way) this.painter.move(t)
    else this.thru(() => { for (const t of way) if (m === 'sculpt') meshModes.sculptMove(t); else if (m === 'weights') weightMode.move(t); else poseMode.move(t) })
    this.sp.ask('marks')
    return true
  }

  up(): boolean {
    const m = this.held
    this.held = null
    if (!m) return false
    if (m === 'paint') this.painter.finish()
    else this.thru(() => (m === 'sculpt' ? meshModes.sculptUp() : m === 'weights' ? weightMode.up() : poseMode.up()))
    this.sp.ask('scene')
    return true
  }

  /** Leaves what is half done. */
  cancel(): void {
    if (this.tune) this.endTune(false)
    if (this.grabbed) this.letGo(false)
    const m = this.held
    this.held = null
    if (m === 'paint') this.painter.drop()
    // A sculpted stroke can't be taken back halfway: it lands, and Undo takes it off.
    else if (m === 'sculpt') this.thru(() => meshModes.sculptUp())
    else if (m === 'weights') weightMode.cancel()
    else if (m === 'pose') poseMode.cancel()
  }

  /** Painting: the stroke is drawn on the view as it is now, and lands when it ends. */
  private paint(t: ToolPointer): boolean {
    const { scene, base, dpr } = this.sp, id = selectedNodeId()
    if (!scene || !id) return false
    const ok = this.thru(() => {
      if (!this.painter.begin(scene, t, { width: base.width, height: base.height, scale: dpr, camera: this.sp.eye() })) return false
      const n = scene.objectMesh(id)?.geometry.getAttribute('position').count ?? 0
      this.coat = { key: this.lens().key, mask: scene.pointColorPicture(id, new Float32Array(n * 3).fill(1), this.coat?.mask ?? undefined), mix: this.coat?.mix ?? document.createElement('canvas') }
      return true
    })
    return !!ok
  }

  // ── Changing a shape ────────────────────────────────────────────────────

  private get editing(): ReturnType<typeof meshModes.editing> {
    const s = this.sp.scene
    return s && modeNow() === 'edit' ? meshModes.editing(s) : null
  }

  /** The middle of what is picked, where the handles go. */
  middle(): Vector3 | null {
    const e = this.editing
    return e && pickedMiddle(e.cache, e.sel, e.mesh)
  }

  /** Round what is picked, for going to it. */
  pickedBox(): Box3 | null {
    const e = this.editing
    if (!e?.sel.verts.size) return null
    const b = new Box3(), p = new Vector3()
    for (const v of e.sel.verts) b.expandByPoint(p.fromArray(e.mesh.pos, v * 3).applyMatrix4(e.cache.toWorld))
    return b
  }

  startWork(kind: ShapeKind): { work: ShapeWork; pivot: Vector3 } | null {
    const e = this.editing, s = this.sp.scene
    if (!e || !s) return null
    if (kind !== 'loop') {
      const say = !e.sel.verts.size ? 'Pick points, edges or faces first.' : (kind === 'extrude' || kind === 'inset') && !e.sel.faces.size ? 'Pick a face first.' : kind === 'bevel' && e.sel.verts.size < 2 ? 'Pick an edge first.' : ''
      if (say) {
        ui().toast(say)
        return null
      }
    }
    this.ops = []
    const pivot = pickedMiddle(e.cache, e.sel) ?? s.shownBox(e.cache.id).getCenter(new Vector3())
    return { work: startWork(e.cache, { verts: new Set(e.sel.verts), faces: new Set(e.sel.faces) }, kind, kind === 'move' || kind === 'turn' || kind === 'size' ? threeState().editFalloff : 0), pivot }
  }

  /** Shows the shape as the pointer has it now. Returns what identifies it, so the same isn't worked out twice. */
  work(w: ShapeWork, m: MoveState, last: string): string {
    const { fly, w: wide, h } = this.sp
    if (w.kind === 'loop') w.at = this.thru(() => meshModes.editPoint(w.cache.scene, m.to.x, m.to.y)) ?? null
    const { ops, say } = workOps(w, m, fly, wide, h), key = JSON.stringify(ops)
    if (key === last) {
      if (!this.failed) spaceState().set({ status: say })
      return key
    }
    this.failed = false
    try {
      const out = ops.length ? runEdits(w.cache.mesh, ops, { verts: new Set(w.sel.verts), faces: new Set(w.sel.faces) }) : null
      meshModes.tryOn(w.cache, out)
      this.ops = ops
      spaceState().set({ status: say })
    } catch (err) {
      meshModes.tryOn(w.cache, null)
      this.ops = []
      this.failed = true
      spaceState().set({ status: (err as Error).message.replace(/^Step \d+ \(\w+\): /, '') })
    }
    return key
  }
  private failed = false

  endWork(w: ShapeWork, keep: boolean): void {
    const { scene, id } = w.cache, ops = this.ops
    this.ops = []
    if (!keep || !ops.length) return meshModes.tryOn(w.cache, null)
    void meshModes.run(scene, id, ops, workLabel(w.kind), w.sel).finally(() => {
      meshModes.tryOn(w.cache, null)
      this.sp.ask('scene')
    })
  }

  /** The wheel while a shape is being changed: cuts, strips or how far the change reaches. */
  wheel(w: ShapeWork, dy: number): boolean {
    if (w.kind === 'loop' || w.kind === 'bevel') w.count = Math.max(1, Math.min(32, w.count + (dy < 0 ? 1 : -1)))
    else if (w.falloff > 0) {
      w.falloff = Math.max(1, Math.round(w.falloff * (dy < 0 ? 1.12 : 1 / 1.12) * 10) / 10)
      threeState().set({ editFalloff: w.falloff })
    } else return false
    return true
  }

  click(e: PointerEvent, p: At): void {
    this.thru(() => meshModes.editClick(this.point(e, p)))
  }

  /** Everything inside a box that can be seen; with only the lines shown, everything inside it. */
  box(x0: number, y0: number, x1: number, y1: number, how: 'only' | 'add' | 'take'): void {
    const e = this.editing
    if (!e) return
    const { cache: c } = e, m = c.mesh, l = Math.min(x0, x1), r = Math.max(x0, x1), t = Math.min(y0, y1), b = Math.max(y0, y1), all = spaceState().look === 'lines', q = new Vector3()
    this.thru(() => {
      const lens = c.scene.lens!
      const taken = (p: Vector3): boolean => {
        const at = lens.project(q.copy(p).applyMatrix4(c.toWorld))
        return at.depth > 0 && at.x >= l && at.x <= r && at.y >= t && at.y <= b && (all || c.picker.sees(localRay(c.scene, c.toLocal, at.x, at.y), p))
      }
      const p = new Vector3(), verts: number[] = [], faces: number[] = []
      if (threeState().editPick === 'faces') {
        const starts = faceStarts(m)
        for (let f = 0; f < m.counts.length; f++) {
          p.set(0, 0, 0)
          for (let k = starts[f]; k < starts[f + 1]; k++) p.add(q.fromArray(m.pos, m.verts[k] * 3))
          if (taken(p.divideScalar(m.counts[f]))) faces.push(f)
        }
      } else for (let v = 0; v < m.pos.length / 3; v++) if (taken(p.fromArray(m.pos, v * 3))) verts.push(v)
      meshModes.pickMany(c, verts, faces, how)
    })
  }

  // ── Keys ────────────────────────────────────────────────────────────────

  /** True when the mode took the key. */
  key(e: KeyboardEvent): boolean {
    const k = e.key.toLowerCase(), m = modeNow(), ctrl = e.ctrlKey || e.metaKey, st = threeState()
    if (this.tune) return this.tuneKey(k), true
    if (this.grabbed) {
      if (k === 'escape') this.letGo(false)
      else if (k === 'enter' || k === ' ') this.letGo(true)
      return true
    }
    if (ctrl && (e.code === 'PageDown' || e.code === 'PageUp')) return stepTab(e.code === 'PageDown' ? 1 : -1), true
    if (k === 'tab' && !ctrl && !e.altKey) return toggleMode(), true
    if (spaceState().waiting && k === 'escape') return spaceState().set({ waiting: false, status: '' }), true
    if (m === 'select') return false
    // A stroke under way finishes first.
    if (this.held) return true
    // What works the view works in every mode.
    if (e.code.startsWith('Numpad') || ['Home', 'Period', 'KeyN', 'KeyZ', 'Backquote'].includes(e.code) || /^f\d+$/.test(k)) return false
    if (k === 'q' && e.altKey) return this.changeObject(), true
    if (m === 'edit') return this.editKey(e, k, ctrl)
    if (m === 'pose') {
      if (!ctrl && (k === 'r' || k === 'g')) this.grab(e, k === 'g')
      else if (k === 'escape') st.set({ poseBone: null })
      return !ctrl
    }
    if (ctrl) return false
    if (k === 'f') this.startTune(e.shiftKey ? 'strength' : 'size')
    else if (m === 'paint') this.paintKey(k)
    else this.thru(() => meshModes.key(e))
    this.sp.ask('marks')
    return true
  }

  private editKey(e: KeyboardEvent, k: string, ctrl: boolean): boolean {
    const sp = this.sp
    if (k === 'f' && e.shiftKey) return sp.startWalking(), true
    if (ctrl && k === 'r') return sp.startJob('loop', null), true
    if (ctrl && k === 'b') return sp.startJob('bevel', null), true
    if (!ctrl && !e.altKey) {
      const kind = ({ g: 'move', r: 'turn', s: 'size', e: 'extrude', i: 'inset' } as Record<string, ShapeKind>)[k]
      if (kind) return sp.startJob(kind, null), true
      if (k === 'o') {
        const st = threeState()
        if (st.editFalloff > 0) this.reach = st.editFalloff
        st.set({ editFalloff: st.editFalloff > 0 ? 0 : this.reach })
        return true
      }
    }
    if (k === 'escape') {
      const c = this.editing?.cache
      if (c) meshModes.pickMany(c, [], [], 'only')
      return true
    }
    const used = this.thru(() => meshModes.key(e))
    sp.ask('scene')
    return !!used || !ctrl
  }
  /** How far a change reaches when O turns it on. */
  private reach = 60

  private paintKey(k: string): void {
    const u = ui(), b = u.options.brush
    if (k === 'x') u.set({ primary: u.secondary, secondary: u.primary })
    else if (k === 'e') threeState().set({ paintErase: !threeState().paintErase })
    else if (k === '[' || k === ']') u.setOption('brush', { size: Math.max(1, Math.min(400, Math.round(b.size * (k === ']' ? 1.15 : 1 / 1.15) + (k === ']' ? 0.5 : -0.5)))) })
  }

  /** The mode goes to the object under the pointer. */
  private changeObject(): void {
    const { scene: s, pointer: p } = this.sp, hit = s && this.sp.pickAt(p.x, p.y).id
    if (!s || !hit || s.isLocked(hit)) return
    const m = modeNow()
    selectNode(hit)
    setSpaceMode(m)
  }

  private grab(e: KeyboardEvent, move: boolean): void {
    const s = this.sp.scene, id = threeState().poseBone
    if (!s || !id || !s.getBone(id)) return ui().toast('Pick a bone first.')
    this.grabbed = !!this.thru(() => poseMode.take(s, id, this.point(e, this.sp.pointer), move))
  }

  private letGo(keep: boolean): void {
    this.grabbed = false
    if (keep) this.thru(() => poseMode.up())
    else poseMode.cancel()
    this.sp.ask('scene')
  }

  // ── The brush's size and strength, with F ───────────────────────────────

  private startTune(what: Tune['what']): void {
    const p = this.sp.pointer, was = what === 'size' ? this.brushSize() : modeNow() === 'paint' ? ui().options.brush.opacity : threeState().sculpt.strength
    this.tune = { what, was, now: was, typed: '', at: { x: p.x - (what === 'size' ? was : was * FULL), y: p.y } }
    this.tuneTo(was)
  }

  private tuneTo(v: number): void {
    const t = this.tune!, size = t.what === 'size'
    t.now = size ? Math.max(1, Math.min(400, Math.round(v))) : Math.max(0.02, Math.min(1, Math.round(v * 100) / 100))
    if (modeNow() === 'paint') ui().setOption('brush', size ? { size: Math.min(400, Math.round(t.now * 2)) } : { opacity: Math.max(0.05, t.now) })
    else threeState().set({ sculpt: { ...threeState().sculpt, ...(size ? { radius: t.now } : { strength: t.now }) } })
    spaceState().set({ status: size ? `Brush size  ${t.now}` : `Strength  ${Math.round(t.now * 100)}%` })
    this.sp.ask('marks')
  }

  private tuneKey(k: string): void {
    const t = this.tune!
    if (k === 'escape') return this.endTune(false)
    if (k === 'enter' || k === ' ') return this.endTune(true)
    if (k === 'backspace') t.typed = t.typed.slice(0, -1)
    else if (/^[0-9.]$/.test(k) && typedNumber(`${t.typed}${k}0`) !== null) t.typed += k
    const n = typedNumber(t.typed)
    if (n !== null) this.tuneTo(t.what === 'size' ? n : n > 1 ? n / 100 : n)
  }

  private endTune(keep: boolean): void {
    if (!keep) this.tuneTo(this.tune!.was)
    this.tune = null
    spaceState().set({ status: '' })
    this.sp.ask('marks')
  }

  // ── Marks over the picture ──────────────────────────────────────────────

  /** What is drawn by the graphics card; the context is in drawn pixels. */
  under(c: CanvasRenderingContext2D, pw: number, ph: number): void {
    const s = this.sp.scene, r = getRenderer(), e = this.editing
    if (!s || !r || !e) return
    if (r.domElement.width !== pw || r.domElement.height !== ph) r.setSize(pw, ph, false)
    this.wires.draw(r, s, this.sp.camera(), e, e.cache.toWorld, threeState().editPick === 'verts', this.sp.dpr)
    c.drawImage(r.domElement, 0, 0, pw, ph, 0, 0, pw, ph)
  }

  /** The rest, in window pixels. */
  over(c: CanvasRenderingContext2D): void {
    const m = modeNow(), { w, h, pointer: p } = this.sp
    if (m === 'weights') this.thru(() => weightMode.overlay(c))
    else if (m === 'pose') this.thru(() => poseMode.overlay(c, true))
    const st = this.painter.stroke, coat = this.coat
    // On the view it was drawn on, until it is on the model itself.
    if (st && coat && coat.key === this.lens().key) {
      const { mix, mask } = coat, x = mix.getContext('2d')!
      if (mix.width !== st.preview.width || mix.height !== st.preview.height) Object.assign(mix, { width: st.preview.width, height: st.preview.height })
      x.globalCompositeOperation = 'copy'
      x.drawImage(st.preview, 0, 0)
      x.globalCompositeOperation = 'destination-in'
      if (mask) x.drawImage(mask, 0, 0)
      c.save()
      c.globalAlpha = st.erase ? 0.45 : 0.9
      c.drawImage(mix, 0, 0, w, h)
      c.restore()
    }
    const t = this.tune
    if (t || (BRUSHES.includes(m) && p.in)) {
      const at = t?.at ?? p, size = this.brushSize(), away = m === 'paint' ? threeState().paintErase : threeState().sculpt.invert
      if (t?.what === 'strength') {
        c.fillStyle = 'rgba(255,255,255,0.22)'
        c.beginPath()
        c.arc(at.x, at.y, t.now * FULL, 0, Math.PI * 2)
        c.fill()
      }
      this.ring(c, at, t?.what === 'strength' ? FULL : size, away ? 'rgba(120,190,255,0.95)' : 'rgba(255,255,255,0.95)')
    }
  }

  /** How far a change reaches past what is picked. */
  drawReach(c: CanvasRenderingContext2D, w: ShapeWork, pivot: Vector3): void {
    if (w.falloff <= 0) return
    const at = flyProject(this.sp.fly, pivot, this.sp.w, this.sp.h)
    if (at.depth > 0) this.ring(c, at, (w.falloff * w.cache.toWorld.getMaxScaleOnAxis()) / this.lens().scale(pivot), 'rgba(255,255,255,0.75)')
  }

  private ring(c: CanvasRenderingContext2D, at: At, r: number, ink: string): void {
    c.lineWidth = 1.5
    for (const [d, i] of [[1, 'rgba(0,0,0,0.5)'], [0, ink]] as const) {
      c.strokeStyle = i
      c.beginPath()
      c.arc(at.x, at.y, Math.max(0.5, r + d), 0, Math.PI * 2)
      c.stroke()
    }
  }

  /** The pointer's look over the picture. */
  cursor(): string {
    const m = modeNow()
    return spaceState().waiting ? 'pointer' : BRUSHES.includes(m) ? 'crosshair' : 'default'
  }

  /** The canvas tools say here when their marks changed. */
  listen(on: boolean): void {
    editor.onMarks = on ? () => this.sp.ask('marks') : null
  }
}

