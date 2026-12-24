// The 3D tool: insert shapes, draw 3D doodles, and move/rotate/scale objects
// with Paint 3D–style handles drawn around the object's on-screen box.

import { Quaternion, Euler, Plane, Vector3 } from 'three'
import { withObjects } from './geo/refs'
import { axisDrag, polylineDistance, screenAngle, segmentDistance, viewPose, wheelFactor } from './transform-math'
import { toCss, toHex } from '../engine/color'
import { editor, type Tool, type ToolPointer } from '../engine/editor'
import { newId, type Point } from '../engine/geom'
import { ui } from '../state/store'
import { DEFAULT_OBJECT_SIZE, ensureScene, makeDoodle, makePrimitive, naturalSize, sizeFromDrag } from './objects'
import type { NodeTransform, SceneLayer } from './scene-layer'
import { activeScene, allScenes, commitSceneEdit, sceneEdit, selectNode, selectedNodeId, selectedNodeIds, threeState } from './state'
import { SHAPE_LABELS, type GroupData, type ObjectData, type ViewState } from './types'
import { ObjectPainter } from './paint-stroke'
import { meshModes } from './mesh-tool'
import { boneAt, poseMode } from './pose-mode'
import { inspectOverlay } from './body-tools'
import { weightMode } from './weight-mode'

type Grip = 'move' | 'scale-nw' | 'scale-ne' | 'scale-se' | 'scale-sw' | 'rot-z' | 'rot-y' | 'rot-x' | 'depth'

interface ScreenBox {
  x0: number
  y0: number
  x1: number
  y1: number
  cx: number
  cy: number
}

type Axis = 'x' | 'y' | 'z'

/** A part of the move/turn gizmo: an axis arrow, a turn ring, or the pivot dot. */
interface GizmoPart {
  kind: 'axis' | 'ring' | 'pivot'
  axis?: Axis
}

/** The gizmo as drawn now, stage pixels. */
interface GizmoGeom {
  /** The pivot, in the scene (world pixels, y up) and on screen. */
  world: Vector3
  c: Point
  axes: Record<Axis, { end: Point; perWorld: Point }>
  rings: Record<Axis, Point[]>
  /** How much each axis points at the viewer (-1..1). */
  facing: Record<Axis, number>
  /** Screen pixels per world pixel across the view at the pivot. */
  scale: number
}

interface Drag {
  kind: 'orbit' | 'insert' | 'doodle' | 'grip' | 'paint' | 'gizmo'
  start: ToolPointer
  last: ToolPointer
  grip?: Grip
  gizmo?: GizmoPart
  geom?: GizmoGeom
  /** Gizmo drags with Alt: the pivot moves, the node stays. */
  pivotOnly?: boolean
  /** The pivot in the scene's frame when the drag began, doc pixels. */
  pivot0?: { x: number; y: number; z: number }
  scene?: SceneLayer
  id?: string
  before?: string
  obj?: NodeTransform
  /** World depth of the node when the drag began. */
  depth?: number
  box?: ScreenBox
  /** Orbit drag: pan instead of turning. */
  pan?: boolean
  view?: ViewState
  points?: Point[]
  readout?: string
}

const SIDE_OFFSET = 24
const SIDE_RADIUS = 10
const CORNER = 8

const GRIP_LABEL: Partial<Record<Grip, string>> = {
  'rot-z': 'Spin',
  'rot-y': 'Turn',
  'rot-x': 'Tilt',
  depth: 'Depth',
  'scale-nw': 'Resize',
  'scale-ne': 'Resize',
  'scale-se': 'Resize',
  'scale-sw': 'Resize'
}

const UI_FONT = '600 11px "Instrument Sans Variable", system-ui, sans-serif'

function screenBox(scene: SceneLayer, id: string): ScreenBox | null {
  const b = scene.projectedBox(id)
  if (!b) return null
  const a = editor.docToScreen(b.x, b.y)
  const c = editor.docToScreen(b.x + b.w, b.y + b.h)
  let x0 = a.x - 6, y0 = a.y - 6, x1 = c.x + 6, y1 = c.y + 6
  const minSize = 28
  if (x1 - x0 < minSize) {
    const m = (x0 + x1) / 2
    x0 = m - minSize / 2
    x1 = m + minSize / 2
  }
  if (y1 - y0 < minSize) {
    const m = (y0 + y1) / 2
    y0 = m - minSize / 2
    y1 = m + minSize / 2
  }
  return { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 }
}

function gripPositions(b: ScreenBox): Record<Exclude<Grip, 'move'>, Point> {
  return {
    'scale-nw': { x: b.x0, y: b.y0 },
    'scale-ne': { x: b.x1, y: b.y0 },
    'scale-se': { x: b.x1, y: b.y1 },
    'scale-sw': { x: b.x0, y: b.y1 },
    'rot-z': { x: b.x0 - SIDE_OFFSET, y: b.cy },
    'rot-y': { x: b.cx, y: b.y0 - SIDE_OFFSET },
    'rot-x': { x: b.x1 + SIDE_OFFSET, y: b.cy },
    depth: { x: b.cx, y: b.y1 + SIDE_OFFSET }
  }
}

function hitGrip(b: ScreenBox, sx: number, sy: number, light = false): Grip | null {
  if (light) return sx >= b.x0 && sx <= b.x1 && sy >= b.y0 && sy <= b.y1 ? 'move' : null
  const g = gripPositions(b)
  for (const k of ['rot-z', 'rot-y', 'rot-x', 'depth'] as const) {
    if (Math.hypot(g[k].x - sx, g[k].y - sy) <= SIDE_RADIUS + 3) return k
  }
  for (const k of ['scale-nw', 'scale-ne', 'scale-se', 'scale-sw'] as const) {
    if (Math.abs(g[k].x - sx) <= CORNER && Math.abs(g[k].y - sy) <= CORNER) return k
  }
  if (sx >= b.x0 && sx <= b.x1 && sy >= b.y0 && sy <= b.y1) return 'move'
  return null
}

function gripCursor(g: Grip): string {
  switch (g) {
    case 'move':
      return 'move'
    case 'scale-nw':
    case 'scale-se':
      return 'nwse-resize'
    case 'scale-ne':
    case 'scale-sw':
      return 'nesw-resize'
    case 'depth':
      return 'ns-resize'
    default:
      return 'grab'
  }
}

/** Rotates an Euler (radians) about a world axis by `angle`. */
function rotateWorld(rot: { x: number; y: number; z: number }, axis: Vector3, angle: number): { x: number; y: number; z: number } {
  const q = new Quaternion().setFromEuler(new Euler(rot.x, rot.y, rot.z, 'XYZ'))
  q.premultiply(new Quaternion().setFromAxisAngle(axis, angle))
  const e = new Euler().setFromQuaternion(q, 'XYZ')
  return { x: e.x, y: e.y, z: e.z }
}

const AXIS_X = new Vector3(1, 0, 0)
const AXIS_Y = new Vector3(0, 1, 0)
const AXIS_Z = new Vector3(0, 0, 1)

/** Ctrl while moving snaps to this grid, doc pixels. */
const SNAP = 10

// ── Move/turn gizmo ─────────────────────────────────────────────────────
// Thin axis arrows and turn rings at the pivot, in the scene's axes (x right,
// y up, z toward the viewer). They sit inside the box handles, which keep working.

const GIZMO_AXIS = 62
const GIZMO_RING = 44
/** The muted axis colours the edit mode guides use. */
const AXIS_COLOR: Record<Axis, string> = { x: 'rgb(224,98,92)', y: 'rgb(122,184,96)', z: 'rgb(98,146,224)' }
const WORLD_AXIS: Record<Axis, Vector3> = { x: AXIS_X, y: AXIS_Y, z: AXIS_Z }
/** For each axis, two in-plane directions u, v with u x v = the axis: a ring's angle grows with a positive turn. */
const RING_BASIS: Record<Axis, [Vector3, Vector3]> = { x: [AXIS_Y, AXIS_Z], y: [AXIS_Z, AXIS_X], z: [AXIS_X, AXIS_Y] }
const AXES: Axis[] = ['x', 'y', 'z']

function gizmoGeom(scene: SceneLayer, id: string): GizmoGeom | null {
  const p = scene.pivotInScene(id)
  if (!p) return null
  const world = scene.docToWorld(p.x, p.y, p.z)
  const screen = (v: Vector3): Point => {
    const d = scene.worldToDoc(v)
    return editor.docToScreen(d.x, d.y)
  }
  const c = screen(world)
  const pose = viewPose(scene.view, scene.height)
  const toViewer = pose.position.clone().sub(world).normalize()
  // A direction across the view: how many screen pixels one world pixel covers at the pivot.
  const across = new Vector3().crossVectors(pose.target.clone().sub(pose.position), AXIS_Y)
  if (across.lengthSq() < 1e-9) across.set(1, 0, 0)
  across.normalize()
  const probe = 20 / Math.max(0.01, editor.view.zoom)
  const a = screen(world.clone().addScaledVector(across, probe))
  const scale = Math.max(1e-4, Math.hypot(a.x - c.x, a.y - c.y) / probe)
  const len = GIZMO_AXIS / scale, rad = GIZMO_RING / scale
  const axes = {} as GizmoGeom['axes'], rings = {} as GizmoGeom['rings'], facing = {} as GizmoGeom['facing']
  for (const k of AXES) {
    const e = screen(world.clone().addScaledVector(WORLD_AXIS[k], len))
    axes[k] = { end: e, perWorld: { x: (e.x - c.x) / len, y: (e.y - c.y) / len } }
    const [u, v] = RING_BASIS[k]
    const pts: Point[] = []
    for (let i = 0; i < 64; i++) {
      const t = (i / 64) * Math.PI * 2
      pts.push(screen(world.clone().addScaledVector(u, Math.cos(t) * rad).addScaledVector(v, Math.sin(t) * rad)))
    }
    rings[k] = pts
    facing[k] = WORLD_AXIS[k].dot(toViewer)
  }
  return { world, c, axes, rings, facing, scale }
}

/** The gizmo part under a stage point: the pivot dot, the nearest arrow, then the nearest ring. */
function hitGizmo(g: GizmoGeom, sx: number, sy: number): GizmoPart | null {
  const p = { x: sx, y: sy }
  if (Math.hypot(sx - g.c.x, sy - g.c.y) <= 7) return { kind: 'pivot' }
  let best: GizmoPart | null = null, bestD = 6
  for (const k of AXES) {
    const e = g.axes[k].end
    if (Math.hypot(e.x - g.c.x, e.y - g.c.y) < 14) continue
    const from = { x: g.c.x + (e.x - g.c.x) * 0.3, y: g.c.y + (e.y - g.c.y) * 0.3 }
    const d = segmentDistance(p, from, e)
    if (d < bestD) {
      best = { kind: 'axis', axis: k }
      bestD = d
    }
  }
  if (best) return best
  bestD = 5
  for (const k of AXES) {
    const d = polylineDistance(p, g.rings[k])
    if (d < bestD) {
      best = { kind: 'ring', axis: k }
      bestD = d
    }
  }
  return best
}

/** Whether the gizmo is on for a node: objects and groups in Select mode. */
/**
 * For the end-to-end tests: where the selected node's gizmo is drawn, in window CSS pixels
 * (centre, arrow tips, and a point on each ring an eighth of a turn round, clear of the arrows), or null when it is not shown.
 */
export function gizmoForTest(): { c: Point; axes: Record<Axis, Point>; rings: Record<Axis, Point>; facing: Record<Axis, number> } | null {
  const scene = activeScene()
  const id = selectedNodeId()
  if (!scene || !id || !gizmoShown(scene, id)) return null
  const g = gizmoGeom(scene, id)
  const r = document.querySelector('.stage__canvas')?.getBoundingClientRect()
  if (!g || !r) return null
  const w = (p: Point): Point => ({ x: r.left + p.x, y: r.top + p.y })
  const axes = {} as Record<Axis, Point>, rings = {} as Record<Axis, Point>
  for (const k of AXES) {
    axes[k] = w(g.axes[k].end)
    rings[k] = w(g.rings[k][8])
  }
  return { c: w(g.c), axes, rings, facing: g.facing }
}

function gizmoShown(scene: SceneLayer, id: string): boolean {
  if (ui().view3d || threeState().mode !== 'select') return false
  const k = scene.nodeKind(id)
  return (k === 'object' || k === 'group') && !scene.isLocked(id)
}

function drawGizmo(ctx: CanvasRenderingContext2D, g: GizmoGeom, active: GizmoPart | null, fill: string, ink: string): void {
  const on = (part: GizmoPart): boolean => !!active && active.kind === part.kind && active.axis === part.axis
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  // Rings first, behind the arrows; rings seen edge-on fade, as they are hard to use.
  for (const k of AXES) {
    const pts = g.rings[k]
    const hot = on({ kind: 'ring', axis: k })
    ctx.globalAlpha = hot ? 1 : 0.45 + 0.45 * Math.min(1, Math.abs(g.facing[k]) * 2)
    ctx.beginPath()
    pts.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)))
    ctx.closePath()
    ctx.lineWidth = 3
    ctx.strokeStyle = 'rgba(0,0,0,0.35)'
    ctx.stroke()
    ctx.lineWidth = hot ? 2 : 1.25
    ctx.strokeStyle = hot ? fill : AXIS_COLOR[k]
    ctx.stroke()
  }
  ctx.globalAlpha = 1
  for (const k of AXES) {
    const e = g.axes[k].end
    const dx = e.x - g.c.x, dy = e.y - g.c.y
    const len = Math.hypot(dx, dy)
    if (len < 14) continue
    const hot = on({ kind: 'axis', axis: k })
    const ux = dx / len, uy = dy / len
    const base = { x: e.x - ux * 8, y: e.y - uy * 8 }
    ctx.beginPath()
    ctx.moveTo(g.c.x + ux * 9, g.c.y + uy * 9)
    ctx.lineTo(base.x, base.y)
    ctx.lineWidth = 3
    ctx.strokeStyle = 'rgba(0,0,0,0.35)'
    ctx.stroke()
    ctx.lineWidth = hot ? 2 : 1.5
    ctx.strokeStyle = hot ? fill : AXIS_COLOR[k]
    ctx.stroke()
    // A small cone at the tip.
    ctx.beginPath()
    ctx.moveTo(e.x, e.y)
    ctx.lineTo(base.x - uy * 3.5, base.y + ux * 3.5)
    ctx.lineTo(base.x + uy * 3.5, base.y - ux * 3.5)
    ctx.closePath()
    ctx.fillStyle = hot ? fill : AXIS_COLOR[k]
    ctx.strokeStyle = 'rgba(0,0,0,0.35)'
    ctx.lineWidth = 1
    ctx.fill()
    ctx.stroke()
  }
  // The pivot: a small ring with a dot.
  const hot = on({ kind: 'pivot' })
  ctx.beginPath()
  ctx.arc(g.c.x, g.c.y, 4.5, 0, Math.PI * 2)
  ctx.fillStyle = hot ? ink : fill
  ctx.fill()
  ctx.lineWidth = 1
  ctx.strokeStyle = ink
  ctx.stroke()
  ctx.beginPath()
  ctx.arc(g.c.x, g.c.y, 1.6, 0, Math.PI * 2)
  ctx.fillStyle = hot ? fill : ink
  ctx.fill()
  ctx.restore()
}

/**
 * What a click on an object selects: the outermost group around it, unless
 * the selection is already that object or a group around it (then that stays,
 * so a selected group can be dragged). Ctrl reaches the object itself.
 */
function clickTarget(scene: SceneLayer, hit: string, e: ToolPointer): string {
  if (e.ctrl) return hit
  const chain = [hit, ...scene.ancestors(hit)]
  const cur = threeState().selectedId
  if (cur && chain.includes(cur)) return cur
  return chain[chain.length - 1]
}

export class ThreeTool implements Tool {
  id = '3d' as const
  private drag: Drag | null = null
  private hoverGrip: Grip | null = null
  private hoverGizmo: GizmoPart | null = null
  /** Wheel zooms of a camera object, gathered into one undo step. */
  private wheelEdit: { scene: SceneLayer; before: string; timer: number } | null = null
  private painter = new ObjectPainter()

  cursor(e: ToolPointer | null): string {
    if (ui().view3d) return this.drag?.kind === 'orbit' ? 'grabbing' : 'grab'
    if (this.drag?.kind === 'grip' && this.drag.grip) return this.drag.grip.startsWith('rot') ? 'grabbing' : gripCursor(this.drag.grip)
    if (this.drag?.kind === 'gizmo') return 'grabbing'
    const mode = threeState().mode
    if (e) {
      const grip = this.gripAt(e)
      if (grip && grip !== 'move') return gripCursor(grip)
      const part = this.gizmoAt(e)
      if (part) return part.kind === 'ring' ? 'grab' : part.kind === 'pivot' && e.alt ? 'crosshair' : 'move'
      if (grip) return gripCursor(grip)
    }
    if (mode === 'pose') {
      const scene = activeScene()
      return poseMode.active() ? 'grabbing' : e && scene && boneAt(scene, e.sx, e.sy) ? 'pointer' : 'default'
    }
    if (mode !== 'select') return 'crosshair'
    if (e) {
      const scene = activeScene()
      if (scene?.pick(e.x, e.y)) return 'pointer'
    }
    return 'default'
  }

  private gripAt(e: ToolPointer): Grip | null {
    // Painting, editing and sculpting press on the object itself: no handles there.
    const mode = threeState().mode
    if (mode === 'paint' || mode === 'edit' || mode === 'sculpt' || mode === 'pose' || mode === 'weights') return null
    const scene = activeScene()
    const id = selectedNodeId()
    if (!scene || !id) return null
    const b = screenBox(scene, id)
    return b ? hitGrip(b, e.sx, e.sy, scene.nodeKind(id) === 'light') : null
  }

  /** The gizmo part under the pointer, when no box handle (other than the inside of the box) is there. */
  private gizmoAt(e: ToolPointer): GizmoPart | null {
    const scene = activeScene()
    const id = selectedNodeId()
    if (!scene || !id || !gizmoShown(scene, id)) return null
    const grip = this.gripAt(e)
    if (grip && grip !== 'move') return null
    const g = gizmoGeom(scene, id)
    return g ? hitGizmo(g, e.sx, e.sy) : null
  }

  hover(e: ToolPointer): void {
    if (threeState().mode === 'sculpt' && !ui().view3d) meshModes.sculptHover(e)
    if (threeState().mode === 'edit' && !ui().view3d) meshModes.editHover(e)
    if (threeState().mode === 'weights' && !ui().view3d) weightMode.hover(e)
    const g = ui().view3d ? null : this.gripAt(e)
    const part = ui().view3d ? null : this.gizmoAt(e)
    if (g !== this.hoverGrip || JSON.stringify(part) !== JSON.stringify(this.hoverGizmo)) {
      this.hoverGrip = g
      this.hoverGizmo = part
      editor.invalidateOverlay()
    }
  }

  /**
   * A plain wheel over the active 3D layer's objects zooms its camera about the pointer
   * (Ctrl+wheel still zooms the canvas). Zooms of a camera object are one undo step.
   */
  wheel(e: ToolPointer, ev: WheelEvent): boolean {
    const scene = activeScene()
    if (!scene || ev.shiftKey || !ev.deltaY) return false
    if (!this.overContent(scene, e)) return false
    const f = wheelFactor(ev.deltaY, ev.deltaMode)
    if (scene.activeCamera) {
      const w = this.wheelEdit
      if (w && w.scene !== scene) this.finishWheel()
      if (!this.wheelEdit) this.wheelEdit = { scene, before: scene.snapshot(), timer: 0 }
      window.clearTimeout(this.wheelEdit.timer)
      this.wheelEdit.timer = window.setTimeout(() => this.finishWheel(), 400)
    }
    scene.zoomViewAt(e.x, e.y, f)
    threeState().bump()
    return true
  }

  private finishWheel(): void {
    const w = this.wheelEdit
    this.wheelEdit = null
    if (!w) return
    window.clearTimeout(w.timer)
    commitSceneEdit(w.scene, 'Zoom camera', w.before)
  }

  /** Whether a canvas point is on the scene's objects: on one, or inside the box around them. */
  private overContent(scene: SceneLayer, e: ToolPointer): boolean {
    if (scene.pick(e.x, e.y)) return true
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const o of scene.objects) {
      if (o.visible === false) continue
      const b = scene.projectedBox(o.id)
      if (!b) continue
      x0 = Math.min(x0, b.x)
      y0 = Math.min(y0, b.y)
      x1 = Math.max(x1, b.x + b.w)
      y1 = Math.max(y1, b.y + b.h)
    }
    return e.x >= x0 && e.x <= x1 && e.y >= y0 && e.y <= y1
  }

  down(e: ToolPointer): void {
    const scene = activeScene()
    if (ui().view3d) {
      // Drag turns the view; Shift-drag (or the right button) slides it.
      // A camera object is part of the scene, so moving it is an undo step; the layer's own view is not.
      if (scene) this.drag = { kind: 'orbit', start: e, last: e, scene, view: { ...scene.view }, pan: e.shift || e.button === 2, ...(scene.activeCamera ? { before: scene.snapshot() } : {}) }
      return
    }
    const mode = threeState().mode
    const part = e.button === 0 ? this.gizmoAt(e) : null
    // The pivot dot without Alt is a plain move, as the inside of the box is.
    if (scene && part && !(part.kind === 'pivot' && !e.alt) && !e.shift) {
      this.beginGizmo(scene, selectedNodeId()!, part, e)
      return
    }
    const grip = this.gripAt(e)
    if (grip && scene && !(e.shift && grip === 'move')) {
      this.beginGrip(scene, selectedNodeId()!, grip, e)
      return
    }
    if (mode === 'insert') {
      this.drag = { kind: 'insert', start: e, last: e }
      return
    }
    if (mode === 'doodle') {
      this.drag = { kind: 'doodle', start: e, last: e, points: [{ x: e.x, y: e.y }] }
      return
    }
    if (mode === 'paint') {
      if (this.painter.begin(scene, e, { width: editor.width, height: editor.height, scale: 1 })) this.drag = { kind: 'paint', start: e, last: e }
      return
    }
    if (mode === 'edit') {
      meshModes.editDown(e)
      return
    }
    if (mode === 'sculpt') {
      meshModes.sculptDown(e)
      return
    }
    if (mode === 'pose') {
      poseMode.down(e)
      return
    }
    if (mode === 'weights') {
      weightMode.down(e)
      return
    }
    // Select mode: lights first (their markers sit on top), then objects on the
    // active layer, then any other 3D layer.
    const lamp = scene?.pickLight(e.x, e.y, 16 / editor.view.zoom)
    const hitHere = lamp ?? scene?.pick(e.x, e.y)
    if (scene && hitHere) {
      const target = lamp ?? clickTarget(scene, hitHere, e)
      if (e.shift) {
        this.togglePicked(target)
        return
      }
      selectNode(target)
      this.beginGrip(scene, target, 'move', e)
      editor.invalidateOverlay()
      return
    }
    for (const other of allScenes()) {
      if (other === scene) continue
      const id = other.pick(e.x, e.y)
      if (id) {
        editor.setActiveLayer(other.layer.id)
        const target = clickTarget(other, id, e)
        selectNode(target)
        this.beginGrip(other, target, 'move', e)
        editor.invalidateOverlay()
        return
      }
    }
    if (threeState().selectedId && !e.shift) {
      selectNode(null)
      editor.invalidateOverlay()
    }
  }

  /** Shift-click: adds a node to the selection, or takes it out. */
  private togglePicked(id: string): void {
    const st = threeState()
    if (!st.selectedId) {
      selectNode(id)
    } else if (id === st.selectedId) {
      const [next, ...rest] = st.picked
      st.set({ selectedId: next ?? null, picked: rest })
    } else {
      st.set({ picked: st.picked.includes(id) ? st.picked.filter((x) => x !== id) : [...st.picked, id] })
    }
    editor.invalidateOverlay()
  }

  /** Double-click inside a selected group selects the next group or object in, toward the one under the pointer. */
  doubleClick(e: ToolPointer): void {
    const scene = activeScene()
    if (!scene || ui().view3d || threeState().mode !== 'select') return
    const hit = scene.pick(e.x, e.y)
    if (!hit) return
    const chain = [hit, ...scene.ancestors(hit)]
    const at = chain.indexOf(threeState().selectedId ?? '')
    if (at > 0) {
      selectNode(chain[at - 1])
      editor.invalidateOverlay()
    }
  }

  private beginGrip(scene: SceneLayer, id: string, grip: Grip, e: ToolPointer): void {
    const obj = scene.nodeTransform(id)
    const box = screenBox(scene, id)
    if (!obj || !box) return
    if (scene.isLocked(id)) return
    this.drag = {
      kind: 'grip',
      grip,
      start: e,
      last: e,
      scene,
      id,
      before: scene.snapshot(),
      obj,
      depth: scene.worldDepth(id),
      box
    }
  }

  private beginGizmo(scene: SceneLayer, id: string, part: GizmoPart, e: ToolPointer): void {
    const obj = scene.nodeTransform(id)
    const geom = gizmoGeom(scene, id)
    const box = screenBox(scene, id)
    const pivot0 = scene.pivotInScene(id)
    if (!obj || !geom || !box || !pivot0 || scene.isLocked(id)) return
    this.drag = {
      kind: 'gizmo', gizmo: part, geom, start: e, last: e, scene, id, before: scene.snapshot(), obj, box, pivot0,
      // Alt on an arrow or the dot moves the pivot alone; a ring always turns.
      depth: scene.worldDepth(id), pivotOnly: e.alt && part.kind !== 'ring'
    }
  }

  /** A gizmo drag: along an arrow, around a ring, or (Alt) the pivot alone. */
  private applyGizmo(d: Drag, e: ToolPointer): void {
    const { scene, id, obj, geom, gizmo: part, pivot0 } = d
    if (!scene || !id || !obj || !geom || !part || !pivot0) return
    const move = { x: e.sx - d.start.sx, y: e.sy - d.start.sy }
    if (part.kind === 'axis' && part.axis) {
      const a = WORLD_AXIS[part.axis]
      let t = axisDrag(geom.axes[part.axis].perWorld, move)
      if (e.ctrl) t = Math.round(t / SNAP) * SNAP
      // The scene's y is up; doc y is down.
      const dd = { x: a.x * t, y: -a.y * t, z: a.z * t }
      if (d.pivotOnly) scene.setPivotInScene(id, { x: pivot0.x + dd.x, y: pivot0.y + dd.y, z: pivot0.z + dd.z })
      else {
        const m = scene.localDelta(id, dd.x, dd.y, dd.z)
        scene.setNodeTransform(id, { position: { x: obj.position.x + m.x, y: obj.position.y + m.y, z: obj.position.z + m.z } })
      }
      d.readout = `${d.pivotOnly ? 'Pivot ' : ''}${part.axis.toUpperCase()} ${t >= 0 ? '+' : ''}${Math.round(t)}`
      return
    }
    if (part.kind === 'ring' && part.axis) {
      const k = part.axis
      let angle: number
      if (Math.abs(geom.facing[k]) > 0.3) {
        // A ring that faces the viewer follows the pointer around the pivot (screen angles run clockwise).
        angle = -screenAngle(geom.c, { x: d.start.sx, y: d.start.sy }, { x: e.sx, y: e.sy }) * Math.sign(geom.facing[k])
      } else {
        // Seen edge-on: the drag along the ring where it was grabbed.
        const pts = geom.rings[k]
        let at = 0, best = Infinity
        pts.forEach((q, i) => {
          const dist = Math.hypot(q.x - d.start.sx, q.y - d.start.sy)
          if (dist < best) {
            best = dist
            at = i
          }
        })
        const p0 = pts[at], p1 = pts[(at + 1) % pts.length]
        const step = Math.hypot(p1.x - p0.x, p1.y - p0.y)
        const dTheta = (Math.PI * 2) / pts.length
        angle = step > 1e-3 ? ((move.x * (p1.x - p0.x) + move.y * (p1.y - p0.y)) / step / step) * dTheta : 0
      }
      if (e.shift) angle = Math.round(angle / (Math.PI / 12)) * (Math.PI / 12)
      scene.setNodeTransform(id, { rotation: rotateWorld(obj.rotation, scene.localAxis(id, WORLD_AXIS[k]), angle) })
      d.readout = `${{ x: 'Tilt', y: 'Turn', z: 'Spin' }[k]} ${Math.round((angle * 180) / Math.PI)}°`
      return
    }
    // The pivot dot with Alt: the pivot slides across the view at its own depth.
    const pose = viewPose(scene.view, scene.height)
    const plane = new Plane().setFromNormalAndCoplanarPoint(pose.position.clone().sub(pose.target).normalize(), geom.world)
    const hit = scene.docRay(e.x, e.y).intersectPlane(plane, new Vector3())
    if (!hit) return
    const p = scene.worldToDocPoint(hit)
    if (e.ctrl) {
      p.x = Math.round(p.x / SNAP) * SNAP
      p.y = Math.round(p.y / SNAP) * SNAP
    }
    scene.setPivotInScene(id, p)
    d.readout = `Pivot ${Math.round(p.x)}, ${Math.round(p.y)}`
  }

  move(e: ToolPointer): void {
    if (weightMode.active()) {
      weightMode.move(e)
      return
    }
    if (poseMode.active()) {
      poseMode.move(e)
      return
    }
    if (meshModes.active()) {
      const mode = threeState().mode
      if (mode === 'edit') meshModes.editMove(e)
      else meshModes.sculptMove(e)
      return
    }
    const d = this.drag
    if (!d) return
    d.last = e
    if (d.kind === 'orbit' && d.scene && d.view && d.pan) {
      // The view slides with the pointer: canvas pixels at the canvas plane, scaled by the zoom.
      const k = 1 / Math.max(0.05, d.view.zoom ?? 1)
      d.scene.setView({ panX: (d.view.panX ?? 0) - (e.x - d.start.x) * k, panY: (d.view.panY ?? 0) - (e.y - d.start.y) * k })
    } else if (d.kind === 'orbit' && d.scene && d.view) {
      d.scene.setView({ yaw: d.view.yaw - (e.sx - d.start.sx) * 0.4, pitch: d.view.pitch + (e.sy - d.start.sy) * 0.4 })
    } else if (d.kind === 'paint') {
      this.painter.move(e)
    } else if (d.kind === 'doodle' && d.points) {
      const last = d.points[d.points.length - 1]
      if (Math.hypot(e.x - last.x, e.y - last.y) * editor.view.zoom >= 2) d.points.push({ x: e.x, y: e.y })
    } else if (d.kind === 'grip') {
      this.applyGrip(d, e)
    } else if (d.kind === 'gizmo') {
      this.applyGizmo(d, e)
    }
    editor.invalidateOverlay()
  }

  private applyGrip(d: Drag, e: ToolPointer): void {
    const { scene, id, obj, box, grip } = d
    if (!scene || !id || !obj || !box || !grip) return
    const dxDoc = e.x - d.start.x, dyDoc = e.y - d.start.y
    const put = (patch: Partial<NodeTransform>): void => scene.setNodeTransform(id, patch)
    const axis = (a: Vector3): Vector3 => scene.localAxis(id, a)
    switch (grip) {
      case 'move': {
        const k = scene.depthFactor(d.depth ?? obj.position.z)
        let dx = dxDoc * k, dy = dyDoc * k
        if (e.shift) {
          if (Math.abs(dx) > Math.abs(dy)) dy = 0
          else dx = 0
        }
        const m = scene.localDelta(id, dx, dy, 0)
        let x = obj.position.x + m.x, y = obj.position.y + m.y
        if (e.ctrl) {
          x = Math.round(x / SNAP) * SNAP
          y = Math.round(y / SNAP) * SNAP
        }
        put({ position: { x, y, z: obj.position.z + m.z } })
        d.readout = e.ctrl ? `${Math.round(x)}, ${Math.round(y)}` : undefined
        break
      }
      case 'scale-nw':
      case 'scale-ne':
      case 'scale-se':
      case 'scale-sw': {
        const r0 = Math.hypot(d.start.sx - box.cx, d.start.sy - box.cy) || 1
        const r1 = Math.hypot(e.sx - box.cx, e.sy - box.cy)
        let k = Math.max(0.05, r1 / r0)
        if (e.ctrl) k = Math.max(0.1, Math.round(k * 10) / 10)
        put({ size: { w: obj.size.w * k, h: obj.size.h * k, d: obj.size.d * k } })
        d.readout = `${Math.round(k * 100)}%`
        break
      }
      case 'rot-z': {
        const a0 = Math.atan2(d.start.sy - box.cy, d.start.sx - box.cx)
        const a1 = Math.atan2(e.sy - box.cy, e.sx - box.cx)
        let delta = a1 - a0
        if (e.shift) delta = Math.round(delta / (Math.PI / 12)) * (Math.PI / 12)
        put({ rotation: rotateWorld(obj.rotation, axis(AXIS_Z), -delta) })
        d.readout = `${Math.round((delta * 180) / Math.PI)}°`
        break
      }
      case 'rot-y':
      case 'rot-x': {
        const px = grip === 'rot-y' ? e.sx - d.start.sx : e.sy - d.start.sy
        let delta = px * 0.012
        if (e.shift) delta = Math.round(delta / (Math.PI / 12)) * (Math.PI / 12)
        put({ rotation: rotateWorld(obj.rotation, axis(grip === 'rot-y' ? AXIS_Y : AXIS_X), delta) })
        d.readout = `${Math.round((delta * 180) / Math.PI)}°`
        break
      }
      case 'depth': {
        const depth = d.depth ?? obj.position.z
        const z = Math.round(Math.max(-scene.distance * 3, Math.min(scene.distance * 0.7, depth - dyDoc * 1.5)))
        const m = scene.localDelta(id, 0, 0, z - depth)
        put({ position: { x: obj.position.x + m.x, y: obj.position.y + m.y, z: obj.position.z + m.z } })
        d.readout = `Depth ${z > 0 ? '+' : ''}${z}`
        break
      }
    }
  }

  up(e: ToolPointer): void {
    if (weightMode.active()) {
      weightMode.up()
      return
    }
    if (poseMode.active()) {
      poseMode.up()
      return
    }
    if (meshModes.active()) {
      if (threeState().mode === 'edit') meshModes.editUp()
      else meshModes.sculptUp()
      return
    }
    const d = this.drag
    this.drag = null
    if (!d) return
    if (d.kind === 'grip' && d.scene && d.before) {
      const labels: Record<Grip, string> = {
        move: 'Move 3D object',
        'scale-nw': 'Resize 3D object',
        'scale-ne': 'Resize 3D object',
        'scale-se': 'Resize 3D object',
        'scale-sw': 'Resize 3D object',
        'rot-z': 'Rotate 3D object',
        'rot-y': 'Rotate 3D object',
        'rot-x': 'Rotate 3D object',
        depth: 'Change 3D depth'
      }
      commitSceneEdit(d.scene, labels[d.grip!], d.before)
    } else if (d.kind === 'gizmo' && d.scene && d.before) {
      const label = d.pivotOnly || d.gizmo?.kind === 'pivot' ? 'Move pivot' : d.gizmo?.kind === 'ring' ? 'Rotate 3D object' : 'Move 3D object'
      commitSceneEdit(d.scene, label, d.before)
    } else if (d.kind === 'orbit' && d.scene && d.before) {
      commitSceneEdit(d.scene, 'Move camera', d.before)
    } else if (d.kind === 'insert') {
      this.finishInsert(d, e)
    } else if (d.kind === 'doodle') {
      this.finishDoodle(d, e)
    } else if (d.kind === 'paint') {
      this.painter.finish()
    }
    editor.invalidateOverlay()
  }

  private colorFor(e: ToolPointer): string {
    return toHex(e.button === 2 ? ui().secondary : ui().primary)
  }

  private finishInsert(d: Drag, e: ToolPointer): void {
    const st = threeState()
    const w = Math.abs(e.x - d.start.x), h = Math.abs(e.y - d.start.y)
    const click = Math.max(w, h) * editor.view.zoom < 6
    const shape = st.shape
    const center = click ? { x: d.start.x, y: d.start.y } : { x: (e.x + d.start.x) / 2, y: (e.y + d.start.y) / 2 }
    const size = click ? naturalSize(shape, DEFAULT_OBJECT_SIZE) : sizeFromDrag(shape, w, h, e.shift)
    const scene = ensureScene()
    const obj = makePrimitive(scene, shape, center, size, { color: this.colorFor(e), finish: st.finish })
    sceneEdit(scene, `Add ${SHAPE_LABELS[shape].toLowerCase()}`, () => scene.addObject(obj))
    selectNode(obj.id)
  }

  private finishDoodle(d: Drag, e: ToolPointer): void {
    const pts = d.points ?? []
    if (pts.length < 3) return
    const st = threeState()
    const obj = makeDoodle(activeScene(), pts, st.edge, { color: this.colorFor(e), finish: st.finish })
    if (!obj) {
      ui().toast('Draw a bigger closed outline to make a 3D doodle.')
      return
    }
    const scene = ensureScene()
    obj.name = obj.name.replace(/\d+$/, String(scene.objects.filter((o) => o.shape === 'doodle').length + 1))
    sceneEdit(scene, 'Add 3D doodle', () => scene.addObject(obj))
    selectNode(obj.id)
  }

  key(e: KeyboardEvent): boolean {
    const scene = activeScene()
    const id = selectedNodeId()
    // Edit and sculpt shortcuts come before the object ones (Delete removes faces, not the object).
    if (meshModes.key(e)) return true
    if (e.key === 'Escape') {
      if (this.cancel()) return true
      if (threeState().selectedId) {
        selectNode(null)
        editor.invalidateOverlay()
        return true
      }
      return false
    }
    if (!scene || !id) return false
    const ctrl = e.ctrlKey || e.metaKey
    if (ctrl && e.key.toLowerCase() === 'g') {
      if (e.shiftKey) ungroupSelected()
      else groupSelected()
      return true
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      deleteSelectedObject()
      return true
    }
    if (ctrl && e.key.toLowerCase() === 'd') {
      duplicateSelectedObject()
      return true
    }
    const nudge: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
    const n = nudge[e.key]
    if (n && !ctrl) {
      const step = e.shiftKey ? 10 : 1
      const o = scene.nodeTransform(id)!
      const m = scene.localDelta(id, n[0] * step, n[1] * step, 0)
      sceneEdit(scene, 'Move 3D object', () =>
        scene.setNodeTransform(id, { position: { x: o.position.x + m.x, y: o.position.y + m.y, z: o.position.z + m.z } })
      )
      editor.invalidateOverlay()
      return true
    }
    return false
  }

  deactivate(): void {
    this.commit()
    this.hoverGrip = null
    this.hoverGizmo = null
  }

  commit(): void {
    const d = this.drag
    if ((d?.kind === 'grip' || d?.kind === 'gizmo') && d.scene && d.before) commitSceneEdit(d.scene, 'Edit 3D object', d.before)
    else if (d?.kind === 'orbit' && d.scene && d.before) commitSceneEdit(d.scene, 'Move camera', d.before)
    this.drag = null
    this.finishWheel()
  }

  cancel(): boolean {
    if (meshModes.cancel()) return true
    if (poseMode.cancel()) return true
    if (weightMode.cancel()) return true
    const d = this.drag
    if (!d) return false
    this.drag = null
    if ((d.kind === 'grip' || d.kind === 'gizmo') && d.scene && d.before) d.scene.load(d.before)
    if (d.kind === 'orbit' && d.scene && d.view) d.scene.setView(d.view)
    editor.invalidateOverlay()
    return true
  }

  // ── Overlay ───────────────────────────────────────────────────────────

  overlay(ctx: CanvasRenderingContext2D): void {
    // The 3D space lies over the canvas and draws these marks itself.
    if (activeScene()?.inSpace) return
    if (!ui().view3d) inspectOverlay(ctx)
    if (!ui().view3d && (threeState().mode === 'edit' || threeState().mode === 'sculpt')) meshModes.overlay(ctx)
    if (!ui().view3d && threeState().mode === 'weights') weightMode.overlay(ctx)
    if (!ui().view3d) poseMode.overlay(ctx, threeState().mode === 'pose' || threeState().mode === 'weights')
    const d = this.drag
    const theme = editor.theme
    const stroke = this.painter.stroke
    if (stroke) {
      // The stroke as drawn so far, until it lands on the model.
      const o = editor.docToScreen(0, 0)
      const z = editor.view.zoom
      ctx.save()
      ctx.globalAlpha = stroke.erase ? 0.45 : 0.9
      ctx.drawImage(stroke.preview, o.x, o.y, editor.width * z, editor.height * z)
      ctx.restore()
    }
    if (d?.kind === 'insert') {
      const a = editor.docToScreen(d.start.x, d.start.y)
      const b = editor.docToScreen(d.last.x, d.last.y)
      ctx.save()
      ctx.setLineDash([5, 4])
      ctx.lineWidth = 1
      ctx.strokeStyle = 'rgba(0,0,0,0.7)'
      ctx.strokeRect(Math.min(a.x, b.x) + 0.5, Math.min(a.y, b.y) + 0.5, Math.abs(b.x - a.x), Math.abs(b.y - a.y))
      ctx.lineDashOffset = 5
      ctx.strokeStyle = 'rgba(255,255,255,0.9)'
      ctx.strokeRect(Math.min(a.x, b.x) + 0.5, Math.min(a.y, b.y) + 0.5, Math.abs(b.x - a.x), Math.abs(b.y - a.y))
      ctx.restore()
      return
    }
    if (d?.kind === 'doodle' && d.points && d.points.length > 1) {
      ctx.save()
      ctx.lineJoin = 'round'
      ctx.lineCap = 'round'
      ctx.beginPath()
      d.points.forEach((p, i) => {
        const s = editor.docToScreen(p.x, p.y)
        if (i === 0) ctx.moveTo(s.x, s.y)
        else ctx.lineTo(s.x, s.y)
      })
      ctx.lineWidth = 4
      ctx.strokeStyle = 'rgba(0,0,0,0.35)'
      ctx.stroke()
      ctx.lineWidth = 2
      ctx.strokeStyle = toCss({ ...ui().primary, a: 1 })
      ctx.stroke()
      // The closing edge, so it's clear the outline will be closed.
      const first = editor.docToScreen(d.points[0].x, d.points[0].y)
      const last = editor.docToScreen(d.points[d.points.length - 1].x, d.points[d.points.length - 1].y)
      ctx.setLineDash([4, 4])
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(last.x, last.y)
      ctx.lineTo(first.x, first.y)
      ctx.stroke()
      ctx.restore()
      return
    }
    if (ui().view3d) return
    const scene = activeScene()
    if (!scene) return
    for (const l of scene.lights) {
      const p = scene.lightMarker(l.id)
      if (p) drawLightMarker(ctx, l.kind, editor.docToScreen(p.x, p.y), l.color, l.visible === false, l.id === threeState().selectedId, theme.handleFill, theme.handleStroke)
    }
    // Shift-clicked extras get a plain outline (Pose mode shows bones instead).
    if (threeState().mode === 'pose') return
    for (const extra of selectedNodeIds().slice(1)) {
      const eb = screenBox(scene, extra)
      if (!eb) continue
      ctx.save()
      ctx.setLineDash([4, 3])
      ctx.lineWidth = 1
      ctx.strokeStyle = theme.handleFill
      ctx.strokeRect(eb.x0, eb.y0, eb.x1 - eb.x0, eb.y1 - eb.y0)
      ctx.restore()
    }
    const id = selectedNodeId()
    if (!id) return
    // Edit and Sculpt draw their own overlay; the box and handles would only be in the way.
    const m = threeState().mode
    if (m === 'edit' || m === 'sculpt' || m === 'paint' || m === 'pose' || m === 'weights') return
    const b = screenBox(scene, id)
    if (!b) return
    if (scene.nodeKind(id) === 'light') return

    ctx.save()
    ctx.lineWidth = 3
    ctx.strokeStyle = 'rgba(0,0,0,0.45)'
    ctx.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0)
    ctx.lineWidth = 1
    ctx.strokeStyle = theme.handleFill
    ctx.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0)

    const g = gripPositions(b)
    const active = d?.kind === 'grip' ? d.grip : this.hoverGrip
    // Thin leaders from the box edges to the side handles.
    ctx.strokeStyle = theme.handleFill
    ctx.globalAlpha = 0.7
    ctx.beginPath()
    ctx.moveTo(b.x0, b.cy); ctx.lineTo(g['rot-z'].x + SIDE_RADIUS, b.cy)
    ctx.moveTo(b.cx, b.y0); ctx.lineTo(b.cx, g['rot-y'].y + SIDE_RADIUS)
    ctx.moveTo(b.x1, b.cy); ctx.lineTo(g['rot-x'].x - SIDE_RADIUS, b.cy)
    ctx.moveTo(b.cx, b.y1); ctx.lineTo(b.cx, g.depth.y - SIDE_RADIUS)
    ctx.stroke()
    ctx.globalAlpha = 1

    for (const k of ['scale-nw', 'scale-ne', 'scale-se', 'scale-sw'] as const) {
      const p = g[k]
      ctx.fillStyle = active === k ? theme.handleStroke : theme.handleFill
      ctx.strokeStyle = theme.handleStroke
      ctx.lineWidth = 1
      ctx.fillRect(p.x - CORNER / 2, p.y - CORNER / 2, CORNER, CORNER)
      ctx.strokeRect(p.x - CORNER / 2 + 0.5, p.y - CORNER / 2 + 0.5, CORNER - 1, CORNER - 1)
    }
    for (const k of ['rot-z', 'rot-y', 'rot-x', 'depth'] as const) {
      drawSideHandle(ctx, k, g[k], active === k, theme.handleFill, theme.handleStroke)
    }

    if (gizmoShown(scene, id)) {
      const geom = gizmoGeom(scene, id)
      if (geom) drawGizmo(ctx, geom, d?.kind === 'gizmo' ? d.gizmo ?? null : this.hoverGizmo, theme.handleFill, theme.handleStroke)
      if (d?.kind === 'gizmo' && d.readout && geom) {
        drawPill(ctx, d.readout, b.cx, b.y1 + SIDE_OFFSET + SIDE_RADIUS + 16, theme.handleStroke, theme.handleFill)
        ctx.restore()
        return
      }
    }

    const label = d?.kind === 'grip' ? d.readout : active ? GRIP_LABEL[active] : undefined
    const anchor = active && active !== 'move' ? g[active] : { x: b.cx, y: b.y1 + SIDE_OFFSET }
    if (label) drawPill(ctx, label, anchor.x, anchor.y + SIDE_RADIUS + 16, theme.handleStroke, theme.handleFill)
    ctx.restore()
  }
}

/** A light's marker: a sun with rays, a bulb ring, a spot cone or an area panel. */
function drawLightMarker(
  ctx: CanvasRenderingContext2D, kind: string, p: Point, color: string, hidden: boolean, active: boolean, fill: string, ink: string
): void {
  ctx.save()
  ctx.translate(p.x, p.y)
  ctx.globalAlpha = hidden ? 0.4 : 1
  ctx.beginPath()
  ctx.arc(0, 0, 11, 0, Math.PI * 2)
  ctx.fillStyle = active ? ink : fill
  ctx.fill()
  ctx.lineWidth = 1
  ctx.strokeStyle = ink
  ctx.stroke()
  ctx.fillStyle = color
  ctx.strokeStyle = active ? fill : ink
  ctx.lineWidth = 1.4
  ctx.beginPath()
  if (kind === 'area') {
    ctx.rect(-5, -4, 10, 8)
    ctx.fill()
    ctx.stroke()
  } else if (kind === 'spot') {
    ctx.moveTo(-2, -5)
    ctx.lineTo(2, -5)
    ctx.lineTo(6, 5)
    ctx.lineTo(-6, 5)
    ctx.closePath()
    ctx.fill()
    ctx.stroke()
  } else {
    ctx.arc(0, 0, kind === 'sun' ? 3.6 : 4.6, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
    if (kind === 'sun') {
      ctx.beginPath()
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2
        ctx.moveTo(Math.cos(a) * 5.6, Math.sin(a) * 5.6)
        ctx.lineTo(Math.cos(a) * 8, Math.sin(a) * 8)
      }
      ctx.stroke()
    }
  }
  ctx.restore()
}

function drawSideHandle(ctx: CanvasRenderingContext2D, kind: Grip, p: Point, active: boolean, fill: string, ink: string): void {
  ctx.save()
  ctx.translate(p.x, p.y)
  ctx.beginPath()
  ctx.arc(0, 0, SIDE_RADIUS, 0, Math.PI * 2)
  ctx.fillStyle = active ? ink : fill
  ctx.fill()
  ctx.lineWidth = 1
  ctx.strokeStyle = ink
  ctx.stroke()
  const glyph = active ? fill : ink
  ctx.strokeStyle = glyph
  ctx.fillStyle = glyph
  ctx.lineWidth = 1.5
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  const arrow = (x: number, y: number, angle: number): void => {
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(angle)
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(-3.2, -2.4)
    ctx.lineTo(-3.2, 2.4)
    ctx.closePath()
    ctx.fill()
    ctx.restore()
  }
  if (kind === 'rot-z') {
    ctx.beginPath()
    ctx.arc(0, 0, 5, -Math.PI * 0.35, Math.PI * 1.35)
    ctx.stroke()
    arrow(5 * Math.cos(-Math.PI * 0.35), 5 * Math.sin(-Math.PI * 0.35), -Math.PI * 0.35 + Math.PI / 2)
  } else if (kind === 'rot-y') {
    ctx.beginPath()
    ctx.ellipse(0, 0, 6, 2.6, 0, Math.PI * 0.15, Math.PI * 1.85)
    ctx.stroke()
    arrow(6 * Math.cos(Math.PI * 0.15), 2.6 * Math.sin(Math.PI * 0.15), Math.PI * 0.6)
  } else if (kind === 'rot-x') {
    ctx.beginPath()
    ctx.ellipse(0, 0, 2.6, 6, 0, -Math.PI * 0.35, Math.PI * 1.35)
    ctx.stroke()
    arrow(2.6 * Math.cos(-Math.PI * 0.35), 6 * Math.sin(-Math.PI * 0.35), 0)
  } else if (kind === 'depth') {
    ctx.beginPath()
    ctx.moveTo(-4, 4)
    ctx.lineTo(4, -4)
    ctx.stroke()
    arrow(4.6, -4.6, -Math.PI / 4)
    arrow(-4.6, 4.6, (Math.PI * 3) / 4)
  }
  ctx.restore()
}

function drawPill(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, bg: string, fg: string): void {
  ctx.save()
  ctx.font = UI_FONT
  const w = ctx.measureText(text).width + 14
  const h = 20
  ctx.fillStyle = bg
  ctx.globalAlpha = 0.92
  ctx.beginPath()
  ctx.roundRect(x - w / 2, y - h / 2, w, h, h / 2)
  ctx.fill()
  ctx.globalAlpha = 1
  ctx.fillStyle = fg
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, x, y + 0.5)
  ctx.restore()
}

// ── Object commands shared by the tool, panel and menus ─────────────────────

function nodeName(scene: SceneLayer, id: string): string {
  return scene.getObject(id)?.name ?? scene.getGroup(id)?.name ?? scene.getLight(id)?.name ?? '3D object'
}

export function deleteSelectedObject(): void {
  const scene = activeScene()
  const ids = selectedNodeIds()
  if (!scene || !ids.length) return
  const label = ids.length === 1 ? `Delete ${nodeName(scene, ids[0]).toLowerCase()}` : `Delete ${ids.length} 3D items`
  sceneEdit(scene, label, () => {
    for (const id of ids) scene.removeNode(id)
  })
  selectNode(null)
  editor.invalidateOverlay()
}

/** Copies an object, or a group with everything in it, offset a little. Returns the copy's id. */
export function duplicateNode(scene: SceneLayer, id: string): string | null {
  const offset = (p: { x: number; y: number; z: number }): { x: number; y: number; z: number } => ({ ...p, x: p.x + 24, y: p.y + 24 })
  const o = scene.getObject(id)
  if (o) {
    const copy: ObjectData = JSON.parse(JSON.stringify(o))
    copy.id = newId('obj')
    copy.name = `${o.name} copy`
    copy.position = offset(o.position)
    // Hidden helpers a boolean uses (a coin's edge cutter, an engraved logo) are the copy's own too, so it looks the same.
    copy.modifiers = copy.modifiers?.map((m) => {
      const helper = m.kind === 'boolean' && m.object ? (scene.getObject(m.object) ?? scene.getGroup(m.object)) : undefined
      const own = helper && helper.visible === false ? duplicateNode(scene, m.object!) : null
      return { ...m, id: newId('mod'), ...(own ? { object: own } : {}) }
    })
    scene.addObject(copy)
    return copy.id
  }
  const g = scene.getGroup(id)
  if (g) {
    const ids = new Map<string, string>([[g.id, newId('grp')]])
    for (const d of scene.descendants(g.id)) ids.set(d, newId(scene.getGroup(d) ? 'grp' : 'obj'))
    const top: GroupData = { ...JSON.parse(JSON.stringify(g)), id: ids.get(g.id)!, name: `${g.name} copy`, position: offset(g.position) }
    scene.addGroup(top)
    for (const d of scene.descendants(g.id)) {
      const sub = scene.getGroup(d)
      if (sub) scene.addGroup({ ...JSON.parse(JSON.stringify(sub)), id: ids.get(d)!, parent: ids.get(sub.parent!) })
    }
    for (const d of scene.descendants(g.id)) {
      const obj = scene.getObject(d)
      if (!obj) continue
      const copy: ObjectData = { ...JSON.parse(JSON.stringify(obj)), id: ids.get(d)!, parent: ids.get(obj.parent!) }
      // A boolean on something in the group keeps using the group's own copy of it.
      copy.modifiers = copy.modifiers?.map((m) => ({ ...withObjects(m, (id) => ids.get(id) ?? id), id: newId('mod'), ...(m.object && ids.has(m.object) ? { object: ids.get(m.object) } : {}) }))
      scene.addObject(copy)
    }
    return top.id
  }
  const l = scene.getLight(id)
  if (l) {
    const copy = { ...JSON.parse(JSON.stringify(l)), id: newId('light'), name: `${l.name} copy`, position: offset(l.position), target: offset(l.target) }
    scene.addLight(copy)
    return copy.id
  }
  return null
}

export function duplicateSelectedObject(): void {
  const scene = activeScene()
  const id = selectedNodeId()
  if (!scene || !id) return
  let copy: string | null = null
  sceneEdit(scene, `Duplicate ${nodeName(scene, id).toLowerCase()}`, () => {
    copy = duplicateNode(scene, id)
  })
  if (copy) selectNode(copy)
  editor.invalidateOverlay()
}

/** Groups the selection (Ctrl+G). */
export function groupSelected(): void {
  const scene = activeScene()
  const ids = selectedNodeIds().filter((id) => scene?.nodeKind(id) !== 'light')
  if (!scene || !ids.length) return
  let group: GroupData | null = null
  sceneEdit(scene, 'Group 3D objects', () => {
    group = scene.makeGroup(ids, `Group ${scene.groups.length + 1}`)
  })
  if (group) selectNode((group as GroupData).id)
  editor.invalidateOverlay()
}

/** Dissolves the selected group (Ctrl+Shift+G); its children stay selected. */
export function ungroupSelected(): void {
  const scene = activeScene()
  const id = selectedNodeId()
  if (!scene || !id || !scene.getGroup(id)) return
  let kids: string[] = []
  sceneEdit(scene, 'Ungroup 3D objects', () => {
    kids = scene.ungroup(id)
  })
  threeState().set({ selectedId: kids[0] ?? null, picked: kids.slice(1) })
  editor.invalidateOverlay()
}

export const threeTool = new ThreeTool()
