// The 3D space at work: one free view of the active 3D layer's scene, drawn
// over the whole window when something changed, with its mouse and keys.

import { Box3, Matrix4, PerspectiveCamera, Quaternion, Vector3 } from 'three'
import { getRenderer } from '../renderer'
import { holdTracers, tracersWanted, type SceneLayer } from '../scene-layer'
import { canFollow, type PathRender } from '../pathtrace'
import { pause } from '../slices'
import { commitSceneEdit, sceneEdit, selectNode, selectedNodeIds, threeState } from '../state'
import { deleteSelectedObject, duplicateNode } from '../tool'
import { cameraView, viewPose } from '../transform-math'
import { AXIS_HEX, GROUND, SpaceDraw, type SpaceLook } from './draw'
import {
  between, cameraFov, copyFly, flyAxes, flyEye, flyMatrix, flyProject, flyRay, frameBox, leaveCamera, lookAround, lookFrom, orbit, slide, startFly, step, throughCamera, upsideDown, wheelZoom, zoomTo,
  type Fly, type SpaceView
} from './fly'
import { AXIS, moveBy, sideAlong, typedNumber, type Lock, type MoveState, type SpaceAxis } from './move'
import { modeNow, SpaceModes } from './modes'
import type { ShapeKind, ShapeWork } from './shape-job'
import { spaceState } from './state'
import { setSpaceMode } from './tabs'

interface Kept {
  fly: Fly
  /** Height of the floor, world pixels. */
  floor: number
}
/** Each scene's view, kept while the app runs. */
const kept = new WeakMap<object, Kept>()

/** The view a scene opens with, in place of one round all of it. */
export const keepView = (scene: object, fly: Fly, floor: number): void => void kept.set(scene, { fly, floor })

/** Something being moved: where each thing was when it began. */
interface Job extends MoveState {
  scene: SceneLayer
  before: string
  nodes: { id: string; world: Matrix4 | null; light?: Vector3; size?: { w: number; h: number; d: number }; turn: Quaternion }[]
  /** Began with a press on the handles: ends when the button is let go. */
  held: boolean
  last: string
  /** Begun with a button beside the view: it counts from where the pointer comes in. */
  waits?: boolean
  /** Edit mode: the shape is changed, and not where things are. */
  work?: ShapeWork
}

type Drag =
  | { kind: 'orbit' | 'slide' | 'zoom' | 'look'; x: number; y: number; over: boolean; depth: number; loop: boolean }
  | { kind: 'press' | 'box'; x: number; y: number; toX: number; toY: number; shift: boolean; ctrl: boolean }
  | null

type Handle = { axis: SpaceAxis } | { free: true }

const AXES: SpaceAxis[] = ['x', 'y', 'z']
const HANDLE = 78
const LIVE = [0.35, 0.5, 0.7, 1]

export class Space {
  scene: SceneLayer | null = null
  fly: Fly = startFly()
  floor = 0
  /** For tests: pictures drawn and how long the last took to hand over, ms. */
  stats = { frames: 0, ms: 0, traced: 0 }

  private draw = new SpaceDraw()
  private modes = new SpaceModes(this)
  w = 1
  h = 1
  dpr = 1
  private raf = 0
  private due = { scene: true, view: true, marks: true }
  private box: Box3 | null = null
  private boxDue = true
  private move: { from: Fly; to: Fly; at: number; ms: number } | null = null
  private drag: Drag = null
  private job: Job | null = null
  private hover: Handle | null = null
  pointer = { x: 0, y: 0, in: false }
  private wheel = { at: 0, x: 0, y: 0, point: new Vector3() }
  private keys = new Set<string>()
  private walkAt = 0
  private pace = 0
  private offs: (() => void)[] = []
  private closed = false

  constructor(readonly base: HTMLCanvasElement, readonly marks: HTMLCanvasElement, private ball: HTMLCanvasElement) {
    const on = <K extends keyof HTMLElementEventMap>(el: HTMLElement, type: K, fn: (e: HTMLElementEventMap[K]) => void, o?: AddEventListenerOptions): void => {
      el.addEventListener(type, fn as EventListener, o)
      this.offs.push(() => el.removeEventListener(type, fn as EventListener, o))
    }
    on(marks, 'pointerdown', (e) => this.down(e))
    on(marks, 'pointermove', (e) => this.moved(e))
    on(marks, 'pointerup', (e) => this.up(e))
    on(marks, 'pointercancel', () => this.dropDrag())
    on(marks, 'pointerleave', () => {
      this.pointer.in = false
      this.ask('marks')
    })
    on(marks, 'wheel', (e) => this.wheeled(e), { passive: false })
    on(marks, 'contextmenu', (e) => e.preventDefault())
    // The middle button would start the browser's own scrolling.
    on(marks, 'mousedown', (e) => { if (e.button === 1) e.preventDefault() })
    const win = <K extends keyof WindowEventMap>(type: K, fn: (e: WindowEventMap[K]) => void, o?: AddEventListenerOptions): void => {
      window.addEventListener(type, fn as EventListener, o)
      this.offs.push(() => window.removeEventListener(type, fn as EventListener, o))
    }
    // Before the canvas's own keys, which mean other things there.
    win('keydown', (e) => this.key(e), { capture: true })
    win('keyup', (e) => { this.keys.delete(e.code) }, { capture: true })
    win('blur', () => this.keys.clear())
    const lock = (): void => { if (document.pointerLockElement !== this.marks) this.stopWalking() }
    document.addEventListener('pointerlockchange', lock)
    this.offs.push(() => document.removeEventListener('pointerlockchange', lock))
    this.modes.listen(true)
    holdTracers(true)
  }

  /** Leaves what is half done, before the mode or the tab changes. */
  dropJob(): void {
    this.endJob(false)
    this.modes.cancel()
    this.drag = null
  }

  /** What the view is drawn through. */
  camera(): ReturnType<SpaceDraw['camera']> {
    return this.draw.camera(this.fly, this.base.width, this.base.height, this.sceneBox())
  }

  dispose(): void {
    this.closed = true
    this.dropJob()
    this.modes.listen(false)
    this.modes.dispose()
    this.stopWalking()
    this.stopLight()
    if (this.raf) cancelAnimationFrame(this.raf)
    this.offs.forEach((off) => off())
    this.setScene(null)
    this.draw.dispose()
    holdTracers(false)
  }

  setScene(scene: SceneLayer | null): void {
    if (scene === this.scene) return
    this.dropJob()
    if (this.scene) {
      kept.set(this.scene, { fly: copyFly(this.fly), floor: this.floor })
      this.scene.showIn(null)
    }
    this.scene = scene
    this.move = null
    this.boxDue = true
    this.stopLight()
    if (scene) {
      const was = kept.get(scene)
      this.fly = was ? copyFly(was.fly) : startFly()
      this.floor = was?.floor ?? this.lowest(scene)
      scene.showIn(() => {
        this.boxDue = true
        this.ask('scene')
      })
      this.first = !was
      // The fields beside the space measure from its floor.
      threeState().bump()
    }
    this.ask('scene')
  }
  /** The view is set round the whole scene once the window's size is known. */
  private first = false

  /** Where the floor goes: under the scene. */
  private lowest(scene: SceneLayer): number {
    const box = scene.shownBox()
    return box.isEmpty() ? 0 : Math.round(box.min.y)
  }

  resize(w: number, h: number, dpr: number): void {
    if (w < 1 || h < 1) return
    this.w = w
    this.h = h
    this.dpr = dpr
    for (const c of [this.base, this.marks]) {
      c.width = Math.round(w * dpr)
      c.height = Math.round(h * dpr)
    }
    this.ball.width = this.ball.clientWidth * dpr
    this.ball.height = this.ball.clientHeight * dpr
    if (this.fly.camera && this.scene) this.fly.fov = cameraFov(this.scene.view, this.scene.width, this.scene.height, w, h)
    // At once: a resized canvas is empty until it is drawn.
    this.due.view = this.due.marks = true
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
    this.frame()
  }

  // ── Drawing ─────────────────────────────────────────────────────────────

  /** Something changed: the scene, the view of it, or only the marks over it. */
  ask(what: 'scene' | 'view' | 'marks'): void {
    if (this.closed) return
    this.due.marks = true
    if (what !== 'marks') this.due.view = true
    if (what === 'scene') this.due.scene = true
    this.raf ||= requestAnimationFrame(() => {
      this.raf = 0
      this.frame()
    })
  }

  private sceneBox(): Box3 | null {
    if (this.boxDue && this.scene) {
      this.box = this.scene.shownBox()
      this.boxDue = false
    }
    return this.box
  }

  private frame(): void {
    const scene = this.scene, t0 = performance.now()
    if (this.closed) return
    if (this.first && scene) {
      this.first = false
      const box = this.sceneBox()
      if (box && !box.isEmpty()) {
        frameBox(this.fly, box, this.w, this.h)
        // With room round it: a start, not a close-up.
        this.fly.dist *= 1.35
      }
    }
    if (this.move) {
      const t = Math.min(1, (t0 - this.move.at) / this.move.ms)
      this.fly = between(this.move.from, this.move.to, t)
      if (t >= 1) this.move = null
      this.due.view = this.due.marks = true
    }
    if (this.job) this.applyJob()
    this.walk(t0)
    const st = spaceState()
    if (st.camera !== this.fly.camera || st.ortho !== this.fly.ortho) st.set({ camera: this.fly.camera, ortho: this.fly.ortho })
    const r = getRenderer(), pw = this.base.width, ph = this.base.height
    if (r && scene && this.due.view) {
      // The traced pictures follow by themselves; until the first is there, the quick one stands in.
      if (st.look === 'light') this.lightChanged(this.due.scene)
      if (st.look !== 'light' || !this.lit) {
        this.draw.scene(r, scene, this.fly, pw, ph, { look: st.look === 'light' ? 'colour' : st.look, box: this.sceneBox(), floor: this.floor, grid: st.grid && st.look !== 'light', squares: st.squares && st.tab === 'uv', still: !this.due.scene })
        this.base.getContext('2d', { alpha: false })!.drawImage(r.domElement, 0, 0, pw, ph, 0, 0, pw, ph)
      }
      this.stats.frames++
    } else if (this.due.view) {
      const c = this.base.getContext('2d', { alpha: false })!
      c.fillStyle = GROUND
      c.fillRect(0, 0, pw, ph)
    }
    this.due.view = this.due.scene = false
    if (this.due.marks) this.drawMarks()
    this.due.marks = false
    this.stats.ms = performance.now() - t0
    if (this.move || st.walking) this.ask('view')
  }

  // ── The real light ──────────────────────────────────────────────────────

  private lit = false
  private lightDue = false
  private lightAt = 0
  private tracing: Promise<void> | null = null
  private path: PathRender | null = null
  private share = 1

  private stopLight(): void {
    this.lit = false
    this.lightDue = false
    this.path?.dispose()
    this.path = null
    if (spaceState().light) spaceState().set({ light: '' })
  }

  private lightChanged(scene: boolean): void {
    this.lightDue = true
    this.lightAt = performance.now()
    // What it was doing no longer shows the view.
    if (this.path && (scene || !this.path.settings.live)) {
      this.path.dispose()
      this.path = null
    }
    this.tracing ??= this.trace().catch((err: unknown) => console.warn('[space] the light could not be drawn:', (err as Error).message)).finally(() => {
      this.tracing = null
      if (this.lightDue && this.wantsLight()) this.lightChanged(false)
    })
  }

  private wantsLight = (): boolean => !this.closed && !!this.scene && spaceState().look === 'light'

  /** Small clean pictures one after the other while the view changes, then the full one, refined where it can be seen. */
  private async trace(): Promise<void> {
    const say = (light: string): void => { if (spaceState().light !== light) spaceState().set({ light }) }
    while (this.wantsLight() && this.lightDue) {
      const scene = this.scene!
      if (tracersWanted() || document.hidden) {
        await pause(200)
        continue
      }
      if (!this.lit) say('Getting the light ready')
      if (!(await scene.freeReady())) {
        await pause(30)
        continue
      }
      if (!this.wantsLight() || this.scene !== scene) return
      const following = canFollow()
      if (following) {
        this.lightDue = false
        const t0 = performance.now(), path = (this.path = scene.traceFree(this.eye(), this.base.width, this.base.height, LIVE[this.share]))
        while (this.path === path && !path.done) if (!(await path.trace(140))) break
        if (this.path === path && path.done) this.showLight(path)
        path.dispose()
        if (this.path === path) this.path = null
        const ms = performance.now() - t0
        if (ms > 130 && this.share) this.share--
        else if (ms < 55 && this.share < LIVE.length - 1) this.share++
        await pause(0)
        if (this.lightDue) continue
      }
      // Left alone for a moment: the whole picture.
      while (performance.now() - this.lightAt < 140) await pause(30)
      if (this.lightDue && following) continue
      this.lightDue = false
      if (!this.wantsLight()) return
      const path = (this.path = scene.traceFree(this.eye(), this.base.width, this.base.height, null))
      let shown = 0
      while (this.path === path && !path.done) {
        if (tracersWanted()) {
          this.lightDue = true
          break
        }
        const ok = await path.trace(path.samples < 8 ? 20 : 60, true)
        if (this.path !== path) break
        if (!ok) {
          await pause(60)
          continue
        }
        const n = path.shown
        if (n > shown && (n < 8 || n - shown >= Math.max(4, n / 8)) && (path.softly || !following)) {
          shown = n
          this.showLight(path)
        }
        say(`Light ${Math.min(99, Math.round((path.samples / path.target) * 100))}%`)
      }
      if (this.path === path && path.done) {
        this.showLight(path)
        if (await path.polish()) if (this.path === path) this.showLight(path)
        if (this.path === path) say('')
      }
      if (this.path === path) this.path = null
      path.dispose()
    }
  }

  /** The view for the tracer, which always sees with perspective: a flat view from very far off looks the same. */
  eye(): PerspectiveCamera {
    const f = copyFly(this.fly)
    if (f.ortho) {
      f.ortho = false
      f.dist *= Math.tan((f.fov * Math.PI) / 360) / Math.tan(Math.PI / 180)
      f.fov = 2
    }
    const cam = new PerspectiveCamera(f.fov, this.base.width / this.base.height, Math.max(0.01, f.dist * 0.005), f.dist * 100 + 1e5)
    flyMatrix(f).decompose(cam.position, cam.quaternion, cam.scale)
    cam.updateMatrixWorld(true)
    cam.updateProjectionMatrix()
    return cam
  }

  private showLight(path: PathRender): void {
    const r = getRenderer(), pw = this.base.width, ph = this.base.height
    if (!r) return
    const c = this.base.getContext('2d', { alpha: false })!
    if (r.domElement.width !== pw || r.domElement.height !== ph) r.setSize(pw, ph, false)
    if (this.scene?.lighting.hdri?.background) {
      this.scene.drawFree(r, this.eye(), { sky: true, still: true })
      c.drawImage(r.domElement, 0, 0, pw, ph, 0, 0, pw, ph)
    } else {
      c.fillStyle = GROUND
      c.fillRect(0, 0, pw, ph)
    }
    path.draw(pw, ph)
    c.drawImage(r.domElement, 0, 0, pw, ph, 0, 0, pw, ph)
    this.lit = true
    this.stats.traced++
  }

  setLook(look: SpaceLook): void {
    this.stopLight()
    spaceState().set({ look })
    this.ask('scene')
  }

  // ── Views ───────────────────────────────────────────────────────────────

  /** Goes to a view so that it can be followed. */
  private go(to: Fly, ms = 190): void {
    this.move = { from: copyFly(this.fly), to, at: performance.now(), ms }
    this.ask('view')
  }

  look(v: SpaceView): void {
    const to = copyFly(this.fly)
    lookFrom(to, v)
    this.go(to)
  }

  /** Shows what is selected, or everything. */
  show(all: boolean): void {
    const scene = this.scene
    if (!scene) return
    const box = new Box3(), part = all ? null : this.modes.pickedBox(), ids = all || part ? [] : selectedNodeIds()
    if (part) box.copy(part)
    for (const id of ids) box.union(scene.shownBox(id))
    if (box.isEmpty()) box.copy(this.sceneBox() ?? new Box3())
    if (box.isEmpty()) box.set(new Vector3(-200, this.floor, -200), new Vector3(200, this.floor + 200, 200))
    const to = copyFly(this.fly)
    frameBox(to, box, this.w, this.h)
    this.go(to, 260)
  }

  toggleOrtho(): void {
    leaveCamera(this.fly)
    this.fly.ortho = !this.fly.ortho
    this.ask('view')
  }

  /** Looks through the scene's camera, or goes back to where it was. */
  toggleCamera(): void {
    const s = this.scene
    if (!s) return
    if (this.fly.camera) {
      const to = this.free ?? startFly()
      this.free = null
      this.go(copyFly(to))
    } else {
      this.free = copyFly(this.fly)
      this.go(throughCamera(s.view, s.width, s.height, this.w, this.h))
    }
  }
  private free: Fly | null = null

  /** Puts the scene's camera where the view is. */
  cameraHere(): void {
    const s = this.scene
    if (!s) return
    const eye = flyEye(this.fly)
    sceneEdit(s, 'Move camera', () => s.aimCamera(s.activeCamera, s.worldToDocPoint(eye), s.worldToDocPoint(this.fly.focus)))
    this.free ??= copyFly(this.fly)
    this.go(throughCamera(s.view, s.width, s.height, this.w, this.h))
  }

  turnBy(dx: number, dy: number): void {
    leaveCamera(this.fly)
    orbit(this.fly, dx, dy, upsideDown(this.fly))
    this.fly.ortho = false
    this.ask('view')
  }

  slideBy(dx: number, dy: number): void {
    if (this.fly.camera) leaveCamera(this.fly)
    slide(this.fly, dx, dy, this.h)
    this.ask('view')
  }

  /** Nearer (above 1) or further, about the middle of the view. */
  zoomBy(k: number): void {
    zoomTo(this.fly, this.fly.focus.clone(), k)
    this.ask('view')
  }

  // ── The pointer ─────────────────────────────────────────────────────────

  private at(e: MouseEvent): { x: number; y: number } {
    const b = this.marks.getBoundingClientRect()
    return { x: e.clientX - b.left, y: e.clientY - b.top }
  }

  pickAt(x: number, y: number): { id: string | null; at: Vector3 | null } {
    const r = getRenderer()
    if (!r || !this.scene) return { id: null, at: null }
    return this.draw.pick(r, this.scene, this.fly, x * this.dpr, y * this.dpr, this.base.width, this.base.height, this.sceneBox())
  }

  private wheeled(e: WheelEvent): void {
    e.preventDefault()
    if (spaceState().walking) {
      this.pace = Math.max(1e-3, this.pace * wheelZoom(e.deltaY, e.deltaMode))
      return
    }
    if (this.job?.work && this.modes.wheel(this.job.work, e.deltaY)) return this.ask('marks')
    const p = this.at(e), now = performance.now(), w = this.wheel
    this.move = null
    // What the wheel goes toward is looked up once, then kept while it turns.
    if (now - w.at > 250 || Math.hypot(p.x - w.x, p.y - w.y) > 4) {
      const hit = this.pickAt(p.x, p.y).at
      if (hit) w.point.copy(hit)
      else {
        const { right, up } = flyAxes(this.fly), k = (2 * this.fly.dist * Math.tan((this.fly.fov * Math.PI) / 360)) / this.h
        w.point.copy(this.fly.focus).addScaledVector(right, (p.x - this.w / 2) * k).addScaledVector(up, (this.h / 2 - p.y) * k)
      }
      w.x = p.x
      w.y = p.y
    }
    w.at = now
    if (this.fly.camera) leaveCamera(this.fly)
    zoomTo(this.fly, w.point, wheelZoom(e.deltaY, e.deltaMode))
    this.ask('view')
  }

  private down(e: PointerEvent): void {
    const p = this.at(e)
    this.pointer = { ...p, in: true }
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    if (spaceState().walking) return this.stopWalking()
    if (this.job) {
      e.preventDefault()
      return this.endJob(e.button === 0)
    }
    const turn = e.button === 1 || (e.button === 0 && e.altKey)
    if (turn) {
      e.preventDefault()
      this.marks.setPointerCapture(e.pointerId)
      const kind = e.shiftKey ? 'slide' : e.ctrlKey ? 'zoom' : 'orbit'
      this.move = null
      let depth = this.fly.dist
      if (kind === 'slide') {
        const hit = this.pickAt(p.x, p.y).at
        if (hit) depth = Math.max(1e-6, flyProject(this.fly, hit, this.w, this.h).depth)
      }
      this.drag = { kind, ...p, over: upsideDown(this.fly), depth, loop: e.button === 0 }
      return
    }
    if (this.modes.down(e, p)) {
      e.preventDefault()
      this.marks.setPointerCapture(e.pointerId)
      return
    }
    if (e.button !== 0) return
    this.marks.setPointerCapture(e.pointerId)
    const handle = this.handleAt(p.x, p.y), tool = spaceState().tool
    if (handle && tool !== 'select') {
      this.startJob(tool, 'axis' in handle ? { axis: handle.axis, others: false } : null, true)
      return
    }
    this.drag = { kind: 'press', ...p, toX: p.x, toY: p.y, shift: e.shiftKey, ctrl: e.ctrlKey }
  }

  private moved(e: PointerEvent): void {
    const p = this.at(e), d = this.drag
    this.pointer = { ...p, in: true }
    if (spaceState().walking) {
      lookAround(this.fly, e.movementX, e.movementY)
      return this.ask('view')
    }
    if (this.job) {
      if (this.job.waits) Object.assign(this.job, { waits: false, from: { ...p }, to: { ...p } })
      const k = e.shiftKey ? 0.1 : 1
      this.job.to = { x: this.job.to.x + e.movementX * k, y: this.job.to.y + e.movementY * k }
      if (!e.shiftKey) this.job.to = p
      this.job.snap = e.ctrlKey
      return this.ask('marks')
    }
    if (this.modes.moved(e, p)) return
    if (!d) {
      const was = JSON.stringify(this.hover)
      this.hover = this.handleAt(p.x, p.y)
      if (JSON.stringify(this.hover) !== was) this.ask('marks')
      return
    }
    if (d.kind === 'press' || d.kind === 'box') {
      d.toX = p.x
      d.toY = p.y
      if (d.kind === 'press' && Math.hypot(p.x - d.x, p.y - d.y) > 4) d.kind = 'box'
      return this.ask('marks')
    }
    const dx = p.x - d.x, dy = p.y - d.y
    d.x = p.x
    d.y = p.y
    if (!dx && !dy) return
    if ('loop' in d) d.loop = false
    if (d.kind === 'orbit') {
      leaveCamera(this.fly)
      this.fly.ortho = false
      orbit(this.fly, dx, dy, d.over)
    } else if (d.kind === 'slide') {
      if (this.fly.camera) leaveCamera(this.fly)
      slide(this.fly, dx, dy, this.h, d.depth)
    } else if (d.kind === 'zoom') zoomTo(this.fly, this.fly.focus.clone(), Math.exp(-dy * 0.008))
    this.ask('view')
  }

  private up(e: PointerEvent): void {
    const d = this.drag
    this.drag = null
    if (this.job?.held) return this.endJob(true)
    if (this.modes.up()) return
    // Alt turns the view; without turning it, it picks the loop there.
    if (d && 'loop' in d && d.loop && modeNow() === 'edit') return this.modes.click(e, this.at(e))
    if (!d || !this.scene || (d.kind !== 'press' && d.kind !== 'box')) return
    if (modeNow() === 'edit') {
      if (d.kind === 'press') this.modes.click(e, d)
      else this.modes.box(d.x, d.y, d.toX, d.toY, e.ctrlKey ? 'take' : e.shiftKey ? 'add' : 'only')
    } else if (d.kind === 'press') this.click(d.x, d.y, e.shiftKey, e.ctrlKey)
    else this.boxed(d.x, d.y, d.toX, d.toY, e.shiftKey)
    this.ask('marks')
  }

  private dropDrag(): void {
    this.drag = null
    if (this.job?.held) this.endJob(false)
    this.modes.cancel()
    this.ask('marks')
  }

  /** A click takes the outermost group round what it hit; inside a selected group, or with Ctrl, the thing itself. */
  private click(x: number, y: number, more: boolean, inner: boolean): void {
    const s = this.scene!, mode = spaceState().waiting
    if (mode) {
      const hit = this.pickAt(x, y).id
      if (!hit) return
      selectNode(hit)
      setSpaceMode(mode)
      return
    }
    let id = this.lightAtPoint(x, y)
    if (!id) {
      const hit = this.pickAt(x, y).id
      if (hit && !s.isLocked(hit)) {
        const chain = [hit, ...s.ancestors(hit)], now = threeState().selectedId, k = now ? chain.indexOf(now) : -1
        id = inner ? hit : k > 0 && !more ? chain[k - 1] : k === 0 ? hit : chain[chain.length - 1]
      }
    }
    if (!more) return selectNode(id)
    if (!id) return
    const ids = selectedNodeIds(), next = ids.includes(id) ? ids.filter((i) => i !== id) : [id, ...ids]
    threeState().set({ selectedId: next[0] ?? null, picked: next.slice(1) })
  }

  private boxed(x0: number, y0: number, x1: number, y1: number, more: boolean): void {
    const s = this.scene!, l = Math.min(x0, x1), r = Math.max(x0, x1), t = Math.min(y0, y1), b = Math.max(y0, y1)
    const top = [...s.groups, ...s.objects].filter((n) => !s.parentOf(n.id) && s.isShown(n.id) && !s.isLocked(n.id)).map((n) => n.id)
    const inside = [...top, ...s.lights.map((n) => n.id)].filter((id) => {
      const box = s.shownBox(id)
      if (box.isEmpty()) return false
      const p = flyProject(this.fly, box.getCenter(new Vector3()), this.w, this.h)
      return p.depth > 0 && p.x >= l && p.x <= r && p.y >= t && p.y <= b
    })
    const ids = more ? [...new Set([...selectedNodeIds(), ...inside])] : inside
    threeState().set({ selectedId: ids[0] ?? null, picked: ids.slice(1) })
  }

  private lightPoint(id: string): Vector3 | null {
    const l = this.scene?.getLight(id)
    return l ? this.scene!.docToWorld(l.position.x, l.position.y, l.position.z) : null
  }

  private lightAtPoint(x: number, y: number): string | null {
    for (const l of this.scene?.lights ?? []) {
      const p = flyProject(this.fly, this.lightPoint(l.id)!, this.w, this.h)
      if (p.depth > 0 && Math.hypot(p.x - x, p.y - y) < 14) return l.id
    }
    return null
  }

  // ── Moving, turning, sizing ─────────────────────────────────────────────

  private pivotOf(id: string): Vector3 | null {
    const s = this.scene!, p = s.pivotInScene(id)
    return p ? s.docToWorld(p.x, p.y, p.z) : this.lightPoint(id)
  }

  /** What is selected, without what comes along inside a selected group, and without what is locked. */
  private movable(): string[] {
    const s = this.scene!, ids = selectedNodeIds()
    return ids.filter((id) => !s.isLocked(id) && !s.ancestors(id).some((a) => ids.includes(a)))
  }

  private pivot(): Vector3 | null {
    if (!this.scene) return null
    const mode = modeNow()
    if (mode !== 'select') return mode === 'edit' ? this.modes.middle() : null
    const at = selectedNodeIds().map((id) => this.pivotOf(id)).filter((p): p is Vector3 => !!p)
    return at.length ? at.reduce((a, b) => a.add(b), new Vector3()).divideScalar(at.length) : null
  }

  startJob(kind: ShapeKind, lock: Lock | null, held = false, waits = false): void {
    const s = this.scene, mode = modeNow()
    if (!s || this.job || (mode !== 'select' && mode !== 'edit')) return
    if (mode === 'edit') {
      const w = this.modes.startWork(kind), at = { x: this.pointer.x, y: this.pointer.y }
      if (!w) return
      this.job = { ...w, kind: kind === 'turn' || kind === 'size' ? kind : 'move', lock, held, scene: s, before: '', typed: '', from: at, to: { ...at }, snap: false, last: '?', nodes: [], waits }
      return this.ask('marks')
    }
    if (kind !== 'move' && kind !== 'turn' && kind !== 'size') return
    const ids = this.movable(), pivot = this.pivot()
    if (!ids.length || !pivot) return
    const p = { x: this.pointer.x, y: this.pointer.y }
    this.job = {
      kind, lock, held, pivot, scene: s, before: s.snapshot(), typed: '', from: p, to: { ...p }, snap: false, last: '',
      nodes: ids.map((id) => {
        const world = s.nodeMatrix(id), turn = new Quaternion()
        world?.decompose(new Vector3(), turn, new Vector3())
        return { id, world, turn, light: this.lightPoint(id) ?? undefined, size: s.getObject(id) ? { ...s.getObject(id)!.size } : undefined }
      })
    }
    this.ask('marks')
  }

  private applyJob(): void {
    const j = this.job!, s = j.scene
    if (j.work) {
      j.last = this.modes.work(j.work, j, j.last)
      return
    }
    const r = moveBy(j, this.fly, this.w, this.h)
    const key = JSON.stringify([r.matrix.elements, j.lock])
    const unit = j.kind === 'turn' ? '°' : '', names = { move: 'Move', turn: 'Turn', size: 'Size' }
    const n = (v: number): string => (Math.abs(v) < 1 ? v.toFixed(3) : v.toFixed(1))
    const lock = j.lock ? (j.lock.others ? ` on ${AXES.filter((a) => a !== j.lock!.axis).join(' and ').toUpperCase()}` : ` along ${j.lock.axis.toUpperCase()}`) : ''
    const typed = j.typed ? ` ${j.typed}${unit}` : typeof r.by === 'number' ? ` ${n(r.by)}${unit}` : ` X ${n(r.by.x)}  Y ${n(r.by.y)}  Z ${n(r.by.z)}`
    spaceState().set({ status: `${names[j.kind]}${lock}${typed}` })
    if (key === j.last) return
    j.last = key
    for (const o of j.nodes) {
      if (o.light) {
        if (j.kind !== 'turn' || j.nodes.length > 1) s.setNodeTransform(o.id, { position: s.worldToDocPoint(o.light.clone().applyMatrix4(r.matrix)) })
        continue
      }
      if (!o.world) continue
      if (j.kind === 'size' && j.lock) {
        // One way only: the thing's own side that runs along the axis, so it never goes askew. Groups grow whole.
        const k = r.by as number, grow = AXES.filter((a) => (a === j.lock!.axis) !== j.lock!.others)
        if (!o.size) {
          s.placeNode(o.id, r.matrix.clone().identity().multiply(new Matrix4().makeTranslation(j.pivot.x, j.pivot.y, j.pivot.z)).multiply(new Matrix4().makeScale(k, k, k)).multiply(new Matrix4().makeTranslation(-j.pivot.x, -j.pivot.y, -j.pivot.z)).multiply(o.world))
          continue
        }
        const size = { ...o.size }, sides = ['w', 'h', 'd'] as const
        for (const a of grow) size[sides[sideAlong(o.turn, a)]] *= k
        s.setNodeTransform(o.id, { size })
        continue
      }
      s.placeNode(o.id, r.matrix.clone().multiply(o.world))
    }
  }

  private endJob(keep: boolean): void {
    const j = this.job
    if (!j) return
    if (keep) this.applyJob()
    this.job = null
    spaceState().set({ status: '' })
    if (j.work) {
      this.modes.endWork(j.work, keep)
      return this.ask('scene')
    }
    if (keep) commitSceneEdit(j.scene, { move: 'Move', turn: 'Turn', size: 'Resize' }[j.kind] + ` 3D ${j.nodes.length > 1 ? 'objects' : 'object'}`, j.before)
    else {
      j.scene.load(j.before)
      threeState().bump()
    }
    this.ask('scene')
  }

  // ── Walking ─────────────────────────────────────────────────────────────

  startWalking(): void {
    if (!this.scene || this.job) return
    this.modes.cancel()
    leaveCamera(this.fly)
    this.fly.ortho = false
    this.keys.clear()
    this.walkAt = performance.now()
    const box = this.sceneBox(), size = box && !box.isEmpty() ? box.getSize(new Vector3()).length() : 1000
    this.pace = Math.max(this.fly.dist * 0.4, size * 0.02)
    spaceState().set({ walking: true, status: 'Walk: W A S D to go, Q and E down and up, wheel for speed, click to stop' })
    try {
      void Promise.resolve(this.marks.requestPointerLock()).catch(() => {})
    } catch { /* The mouse then only looks round while it is over the window. */ }
    this.ask('view')
  }

  stopWalking(): void {
    if (!spaceState().walking) return
    spaceState().set({ walking: false, status: '' })
    this.keys.clear()
    if (document.pointerLockElement === this.marks) document.exitPointerLock()
    this.ask('view')
  }

  private walk(now: number): void {
    if (!spaceState().walking) return
    const dt = Math.min(0.1, (now - this.walkAt) / 1000), k = this.keys
    this.walkAt = now
    const on = (...codes: string[]): number => (codes.some((c) => k.has(c)) ? 1 : 0)
    const v = this.pace * dt * (on('ShiftLeft', 'ShiftRight') ? 4 : 1)
    const ahead = on('KeyW', 'ArrowUp') - on('KeyS', 'ArrowDown'), side = on('KeyD', 'ArrowRight') - on('KeyA', 'ArrowLeft'), rise = on('KeyE', 'Space') - on('KeyQ')
    if (ahead || side || rise) {
      step(this.fly, ahead * v, side * v, rise * v)
      this.due.view = this.due.marks = true
    }
  }

  // ── Keys ────────────────────────────────────────────────────────────────

  private key(e: KeyboardEvent): void {
    const el = e.target as HTMLElement | null
    if (el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) return
    if (document.querySelector('.menu, .palette, .popover, .dialog') || !this.scene) return
    // The nodes and the flat layout beside the view have keys of their own.
    if (!this.job && document.querySelector('.nodes:hover, .uvs:hover')) return
    const st = spaceState()
    if (st.walking) {
      if (e.code === 'Escape' || e.code === 'Enter') this.stopWalking()
      else this.keys.add(e.code)
      return this.eat(e)
    }
    if (this.job) {
      this.jobKey(e)
      return this.eat(e)
    }
    if (this.modes.key(e)) return this.eat(e)
    // Undo, save and the like work as everywhere.
    if ((e.ctrlKey || e.metaKey) && !e.code.startsWith('Numpad')) return
    if (this.command(e)) this.eat(e)
    // Letters that pick a brush on the canvas have no meaning here.
    else if (e.key.length === 1) this.eat(e)
  }

  private eat(e: KeyboardEvent): void {
    e.preventDefault()
    e.stopImmediatePropagation()
  }

  private jobKey(e: KeyboardEvent): void {
    const j = this.job!, k = e.key.toLowerCase()
    if (k === 'escape') return this.endJob(false)
    if (k === 'enter' || k === ' ') return this.endJob(true)
    if (k === 'x' || k === 'y' || k === 'z') {
      const same = j.lock?.axis === k && j.lock.others === e.shiftKey
      j.lock = same ? null : { axis: k, others: e.shiftKey }
      if (j.kind === 'size') this.backToStart(j)
    } else if ((k === 'g' || k === 'r' || k === 's') && (!j.work || ['move', 'turn', 'size'].includes(j.work.kind))) {
      this.backToStart(j)
      j.kind = k === 'g' ? 'move' : k === 'r' ? 'turn' : 'size'
      j.from = { ...j.to }
      if (j.work) j.work.kind = j.kind
    } else if (k === 'backspace') j.typed = j.typed.slice(0, -1)
    else if (k === '-') j.typed = j.typed.startsWith('-') ? j.typed.slice(1) : `-${j.typed}`
    else if (/^[0-9.]$/.test(k) && typedNumber(`${j.typed}${k}0`) !== null) j.typed += k
    this.ask('marks')
  }

  private backToStart(j: Job): void {
    if (j.work) return
    j.scene.load(j.before)
    j.last = ''
  }

  private command(e: KeyboardEvent): boolean {
    const st = spaceState(), code = e.code, back = e.ctrlKey
    const views: Record<string, [SpaceView, SpaceView]> = { Numpad1: ['front', 'back'], Numpad3: ['right', 'left'], Numpad7: ['top', 'bottom'] }
    if (views[code]) return this.look(views[code][back ? 1 : 0]), true
    const turns: Record<string, [number, number]> = { Numpad4: [35, 0], Numpad6: [-35, 0], Numpad8: [0, 35], Numpad2: [0, -35] }
    if (turns[code]) return this.turnBy(...turns[code]), true
    switch (code) {
      case 'Numpad0': if (e.ctrlKey && e.altKey) this.cameraHere(); else this.toggleCamera(); return true
      case 'Numpad5': this.toggleOrtho(); return true
      case 'Numpad9': this.fly.yaw += Math.PI; leaveCamera(this.fly); this.ask('view'); return true
      case 'NumpadAdd': this.zoomBy(1.25); return true
      case 'NumpadSubtract': this.zoomBy(0.8); return true
      case 'NumpadDecimal': case 'Period': case 'KeyF': if (e.shiftKey && code === 'KeyF') this.startWalking(); else this.show(false); return true
      case 'Home': this.show(true); return true
      case 'Backquote': if (e.shiftKey) this.startWalking(); return true
      case 'KeyG': this.startJob('move', null); return true
      case 'KeyR': this.startJob('turn', null); return true
      case 'KeyS': this.startJob('size', null); return true
      case 'KeyX': case 'Delete': deleteSelectedObject(); return true
      case 'KeyD': if (e.shiftKey) this.copy(); return true
      case 'KeyA': if (e.shiftKey) document.querySelector<HTMLButtonElement>('.space [data-act=add]')?.click(); else this.all(!e.altKey); return true
      case 'KeyH': this.hide(e.altKey); return true
      case 'KeyN': st.set({ side: !st.side }); return true
      case 'KeyZ': {
        const order: SpaceLook[] = ['grey', 'colour', 'light', 'lines']
        this.setLook(e.shiftKey ? (st.look === 'lines' ? 'grey' : 'lines') : order[(order.indexOf(st.look) + 1) % order.length])
        return true
      }
      case 'Escape': selectNode(null); this.ask('marks'); return true
    }
    return false
  }

  private all(on: boolean): void {
    const s = this.scene!
    const ids = on ? [...s.groups, ...s.objects].filter((n) => !s.parentOf(n.id) && s.isShown(n.id)).map((n) => n.id) : []
    threeState().set({ selectedId: ids[0] ?? null, picked: ids.slice(1) })
    this.ask('marks')
  }

  private hide(showAll: boolean): void {
    const s = this.scene!, ids = selectedNodeIds()
    if (!showAll && !ids.length) return
    sceneEdit(s, showAll ? 'Show everything' : 'Hide', () => {
      if (showAll) {
        for (const o of s.objects) if (o.visible === false && !o.modifiers?.length) s.updateObject(o.id, { visible: undefined })
        for (const g of s.groups) if (g.visible === false) s.updateGroup(g.id, { visible: undefined })
      } else for (const id of ids) {
        if (s.getObject(id)) s.updateObject(id, { visible: false })
        else if (s.getGroup(id)) s.updateGroup(id, { visible: false })
        else s.updateLight(id, { visible: false })
      }
    })
    if (!showAll) selectNode(null)
  }

  /** Copies what is selected and picks the copies up at once. */
  private copy(): void {
    const s = this.scene!, ids = this.movable().filter((id) => !s.getLight(id))
    if (!ids.length) return
    const made: string[] = []
    sceneEdit(s, 'Duplicate', () => {
      for (const id of ids) {
        const world = s.nodeMatrix(id), c = duplicateNode(s, id)
        if (!c) continue
        if (world) s.placeNode(c, world)
        made.push(c)
      }
    })
    threeState().set({ selectedId: made[0] ?? null, picked: made.slice(1) })
    this.startJob('move', null)
  }

  // ── Marks over the picture ──────────────────────────────────────────────

  private handles(): { c: { x: number; y: number }; k: number; ends: Record<SpaceAxis, { x: number; y: number }>; rings: Record<SpaceAxis, { x: number; y: number; front: boolean }[]> } | null {
    const p = this.pivot(), tool = spaceState().tool
    if (!p || tool === 'select' || (modeNow() === 'select' && !this.movable().length)) return null
    const c = flyProject(this.fly, p, this.w, this.h)
    if (c.depth <= 0) return null
    const k = ((2 * (this.fly.ortho ? this.fly.dist : c.depth) * Math.tan((this.fly.fov * Math.PI) / 360)) / this.h) * HANDLE
    const eye = flyEye(this.fly), toward = this.fly.ortho ? flyAxes(this.fly).ahead.negate() : eye.sub(p).normalize()
    const ends = {} as Record<SpaceAxis, { x: number; y: number }>, rings = {} as Record<SpaceAxis, { x: number; y: number; front: boolean }[]>
    for (const a of AXES) {
      ends[a] = flyProject(this.fly, p.clone().addScaledVector(AXIS[a], k), this.w, this.h)
      const u = AXIS[a === 'x' ? 'y' : 'x'], v = new Vector3().crossVectors(AXIS[a], u)
      rings[a] = Array.from({ length: 65 }, (_, i) => {
        const t = (i / 64) * Math.PI * 2, d = u.clone().multiplyScalar(Math.cos(t)).addScaledVector(v, Math.sin(t))
        const q = flyProject(this.fly, p.clone().addScaledVector(d, k), this.w, this.h)
        return { x: q.x, y: q.y, front: d.dot(toward) > -0.05 }
      })
    }
    return { c, k, ends, rings }
  }

  private handleAt(x: number, y: number): Handle | null {
    const g = this.handles()
    if (!g) return null
    const near = (a: { x: number; y: number }, b: { x: number; y: number }): number => {
      const dx = b.x - a.x, dy = b.y - a.y, l = dx * dx + dy * dy, t = l ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / l)) : 0
      return Math.hypot(x - a.x - t * dx, y - a.y - t * dy)
    }
    let best: SpaceAxis | null = null, bestD = 8
    for (const a of AXES) {
      let d = Infinity
      if (spaceState().tool === 'turn') {
        const r = g.rings[a]
        for (let i = 1; i < r.length; i++) if (r[i].front || r[i - 1].front) d = Math.min(d, near(r[i - 1], r[i]))
      } else if (Math.hypot(g.ends[a].x - g.c.x, g.ends[a].y - g.c.y) > 14) d = near({ x: g.c.x + (g.ends[a].x - g.c.x) * 0.2, y: g.c.y + (g.ends[a].y - g.c.y) * 0.2 }, g.ends[a])
      if (d < bestD) {
        bestD = d
        best = a
      }
    }
    if (best) return { axis: best }
    return spaceState().tool !== 'turn' && Math.hypot(x - g.c.x, y - g.c.y) < 10 ? { free: true } : null
  }

  private drawMarks(): void {
    const c = this.marks.getContext('2d')!, s = this.scene, r = getRenderer(), pw = this.marks.width, ph = this.marks.height
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.clearRect(0, 0, pw, ph)
    const mode = modeNow(), cursor = this.modes.cursor()
    if (this.marks.style.cursor !== cursor) this.marks.style.cursor = cursor
    if (mode !== 'select') this.modes.under(c, pw, ph)
    else if (s && r) {
      const ids = selectedNodeIds()
      if (ids.length && this.draw.outline(r, s, this.fly, pw, ph, this.sceneBox(), ids.slice(0, 1), ids.slice(1), 1.6 * this.dpr)) c.drawImage(r.domElement, 0, 0, pw, ph, 0, 0, pw, ph)
    }
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    c.lineCap = 'round'
    c.lineJoin = 'round'
    if (s && !spaceState().walking) {
      this.drawCamera(c, s)
      if (mode === 'select') this.drawLights(c, s)
      else this.modes.over(c)
      this.drawHandles(c)
    }
    const d = this.drag
    if (d?.kind === 'box') {
      c.fillStyle = 'rgba(255,255,255,0.06)'
      c.strokeStyle = 'rgba(255,255,255,0.75)'
      c.setLineDash([4, 3])
      c.lineWidth = 1
      c.fillRect(d.x, d.y, d.toX - d.x, d.toY - d.y)
      c.strokeRect(d.x + 0.5, d.y + 0.5, d.toX - d.x, d.toY - d.y)
      c.setLineDash([])
    }
    this.drawBall()
  }

  private line(c: CanvasRenderingContext2D, a: Vector3, b: Vector3): void {
    // What is behind the viewer has no place on the screen: the line is cut at it.
    const { ahead } = flyAxes(this.fly), eye = flyEye(this.fly), near = this.fly.ortho ? -Infinity : this.fly.dist * 1e-3
    const da = a.clone().sub(eye).dot(ahead), db = b.clone().sub(eye).dot(ahead)
    if (da < near && db < near) return
    const cut = (p: Vector3, q: Vector3, dp: number, dq: number): Vector3 => (dp >= near ? p : p.clone().lerp(q, (near - dp) / (dq - dp)))
    const p = flyProject(this.fly, cut(a, b, da, db), this.w, this.h), q = flyProject(this.fly, cut(b, a, db, da), this.w, this.h)
    c.beginPath()
    c.moveTo(p.x, p.y)
    c.lineTo(q.x, q.y)
    c.stroke()
  }

  private drawCamera(c: CanvasRenderingContext2D, s: SceneLayer): void {
    if (this.fly.camera) {
      // The canvas, as the camera has it; what is outside won't be in the picture.
      const t = Math.tan((s.fov * Math.PI) / 360) / Math.tan((this.fly.fov * Math.PI) / 360), hh = (this.h / 2) * t, hw = hh * (s.width / s.height), x = this.w / 2 - hw, y = this.h / 2 - hh
      c.fillStyle = 'rgba(0,0,0,0.45)'
      c.beginPath()
      c.rect(0, 0, this.w, this.h)
      c.rect(x, y, hw * 2, hh * 2)
      c.fill('evenodd')
      c.strokeStyle = 'rgba(255,255,255,0.7)'
      c.lineWidth = 1
      c.strokeRect(x + 0.5, y + 0.5, hw * 2, hh * 2)
      return
    }
    const v = 'id' in s.view ? cameraView(s.view as Parameters<typeof cameraView>[0]) : s.view, { position, radius } = viewPose(v, s.height)
    const f = throughCamera(v, s.width, s.height, this.w, this.h), { right, up, ahead } = flyAxes(f)
    const box = this.sceneBox(), size = box && !box.isEmpty() ? box.getSize(new Vector3()).length() : 400
    const len = Math.min(radius * 0.3, size * 0.16), hh = Math.tan((s.fov * Math.PI) / 360) * len, hw = hh * (s.width / s.height)
    const at = (x: number, y: number): Vector3 => position.clone().addScaledVector(ahead, len).addScaledVector(right, x * hw).addScaledVector(up, y * hh)
    const q = [at(-1, 1), at(1, 1), at(1, -1), at(-1, -1)]
    c.strokeStyle = 'rgba(16,16,16,0.95)'
    c.lineWidth = 1.4
    q.forEach((p, i) => {
      this.line(c, p, q[(i + 1) % 4])
      this.line(c, position, p)
    })
    const roof = [at(-0.45, 1.16), at(0.45, 1.16), at(0, 1.75)]
    roof.forEach((p, i) => this.line(c, p, roof[(i + 1) % 3]))
  }

  private drawLights(c: CanvasRenderingContext2D, s: SceneLayer): void {
    const picked = selectedNodeIds()
    for (const l of s.lights) {
      if (l.visible === false) continue
      const w = this.lightPoint(l.id)!, p = flyProject(this.fly, w, this.w, this.h)
      if (p.depth <= 0) continue
      const ink = picked[0] === l.id ? '#ff9d2e' : picked.includes(l.id) ? '#e8620f' : 'rgba(14,14,14,0.95)'
      c.strokeStyle = ink
      c.lineWidth = 1
      // Straight down to the floor, which shows where it hangs.
      c.globalAlpha = 0.7
      this.line(c, w, new Vector3(w.x, this.floor, w.z))
      c.globalAlpha = 1
      c.lineWidth = 1.4
      c.beginPath()
      c.arc(p.x, p.y, 4, 0, Math.PI * 2)
      c.stroke()
      c.setLineDash([2.5, 2.8])
      c.beginPath()
      c.arc(p.x, p.y, 8.5, 0, Math.PI * 2)
      c.stroke()
      c.setLineDash([])
    }
  }

  private drawHandles(c: CanvasRenderingContext2D): void {
    const j = this.job
    if (j) {
      if (j.work) this.modes.drawReach(c, j.work, j.pivot)
      if (!j.lock) return
      c.lineWidth = 1.2
      for (const a of AXES) if ((a === j.lock.axis) !== j.lock.others) {
        const far = Math.max(1e5, this.fly.dist * 100)
        c.strokeStyle = AXIS_HEX[a]
        this.line(c, j.pivot.clone().addScaledVector(AXIS[a], -far), j.pivot.clone().addScaledVector(AXIS[a], far))
      }
      return
    }
    const g = this.handles(), tool = spaceState().tool
    if (!g) return
    const lit = (a: SpaceAxis): boolean => !!this.hover && 'axis' in this.hover && this.hover.axis === a
    if (tool === 'turn') {
      for (const a of AXES) {
        c.strokeStyle = lit(a) ? '#ffffff' : AXIS_HEX[a]
        c.lineWidth = lit(a) ? 3 : 2.2
        c.beginPath()
        let on = false
        for (const p of g.rings[a]) {
          if (p.front && on) c.lineTo(p.x, p.y)
          else c.moveTo(p.x, p.y)
          on = p.front
        }
        c.stroke()
      }
      return
    }
    for (const a of AXES) {
      const e = g.ends[a], dx = e.x - g.c.x, dy = e.y - g.c.y, l = Math.hypot(dx, dy)
      if (l < 14) continue
      const ink = lit(a) ? '#ffffff' : AXIS_HEX[a], ux = dx / l, uy = dy / l
      c.strokeStyle = c.fillStyle = ink
      c.lineWidth = lit(a) ? 3 : 2.2
      c.beginPath()
      c.moveTo(g.c.x + ux * 13, g.c.y + uy * 13)
      c.lineTo(e.x - ux * 8, e.y - uy * 8)
      c.stroke()
      c.beginPath()
      if (tool === 'move') {
        c.moveTo(e.x + ux * 5, e.y + uy * 5)
        c.lineTo(e.x - ux * 9 - uy * 5.5, e.y - uy * 9 + ux * 5.5)
        c.lineTo(e.x - ux * 9 + uy * 5.5, e.y - uy * 9 - ux * 5.5)
      } else c.rect(e.x - 4.5, e.y - 4.5, 9, 9)
      c.fill()
    }
    c.strokeStyle = this.hover && 'free' in this.hover ? '#ffffff' : 'rgba(255,255,255,0.8)'
    c.lineWidth = 1.5
    c.beginPath()
    c.arc(g.c.x, g.c.y, 7, 0, Math.PI * 2)
    c.stroke()
  }

  // ── The view ball ───────────────────────────────────────────────────────

  /** The ball's six ends, the nearest last. */
  private ballEnds(): { axis: SpaceAxis; minus: boolean; x: number; y: number; z: number; view: SpaceView }[] {
    const { right, up, ahead } = flyAxes(this.fly), size = this.ball.clientWidth || 88, r = size / 2 - 11
    const views: Record<SpaceAxis, [SpaceView, SpaceView]> = { x: ['right', 'left'], y: ['back', 'front'], z: ['top', 'bottom'] }
    return AXES.flatMap((axis) => [false, true].map((minus) => {
      const d = AXIS[axis].clone().multiplyScalar(minus ? -1 : 1)
      return { axis, minus, x: size / 2 + d.dot(right) * r, y: size / 2 - d.dot(up) * r, z: -d.dot(ahead), view: views[axis][minus ? 1 : 0] }
    })).sort((a, b) => a.z - b.z)
  }

  private ballHover: SpaceView | null = null

  /** The view an end of the ball stands for, at a point of it. */
  ballAt(x: number, y: number): SpaceView | null {
    return this.ballEnds().reverse().find((e) => Math.hypot(e.x - x, e.y - y) < 10.5)?.view ?? null
  }

  setBallHover(v: SpaceView | null): void {
    if (v === this.ballHover) return
    this.ballHover = v
    this.ask('marks')
  }

  private drawBall(): void {
    const c = this.ball.getContext('2d')!, size = this.ball.clientWidth || 88
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    c.clearRect(0, 0, size, size)
    c.textAlign = 'center'
    c.textBaseline = 'middle'
    c.font = '700 11px "Instrument Sans Variable", system-ui, sans-serif'
    for (const e of this.ballEnds()) {
      const ink = AXIS_HEX[e.axis], on = this.ballHover === e.view
      // Further ends are duller, so the direction reads at a glance.
      c.globalAlpha = 0.62 + 0.38 * ((e.z + 1) / 2)
      c.strokeStyle = c.fillStyle = ink
      if (!e.minus) {
        c.lineWidth = 2.2
        c.beginPath()
        c.moveTo(size / 2, size / 2)
        c.lineTo(e.x, e.y)
        c.stroke()
      }
      c.beginPath()
      c.arc(e.x, e.y, 9, 0, Math.PI * 2)
      if (e.minus) {
        c.save()
        c.fillStyle = GROUND
        c.fill()
        c.globalAlpha *= 0.35
        c.fillStyle = ink
        c.fill()
        c.restore()
        c.lineWidth = 1.6
        c.stroke()
      } else c.fill()
      if (!e.minus || on) {
        c.globalAlpha = 1
        c.fillStyle = on ? '#ffffff' : '#161616'
        c.fillText(`${e.minus ? '−' : ''}${e.axis.toUpperCase()}`, e.x, e.y + 0.5)
      }
      c.globalAlpha = 1
    }
  }

  /** A ray through a window point, for tests. */
  ray(x: number, y: number): { from: Vector3; dir: Vector3 } {
    return flyRay(this.fly, x, y, this.w, this.h)
  }
}

/** The space on the screen now, if it is open. */
let live: Space | null = null
export const liveSpace = (): Space | null => live
export const setLiveSpace = (s: Space | null): void => {
  live = s
}
export const redrawMarks = (): void => live?.ask('marks')
