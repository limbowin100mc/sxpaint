// Pointer handling for the 3D tool's Edit and Sculpt modes: picking faces and
// vertices, dragging them, live brush strokes, and the wireframe overlay.

import { Line3, Plane, Ray, Vector3, type Matrix4 } from 'three'
import { editor, type ToolPointer } from '../engine/editor'
import { ui } from '../state/store'
import { facesOfVerts, runEdits, type EditOp, type EditSelection } from './edit-ops'
import {
  brushSettings, commitSculpt, commitShapeKey, editObject, editSelection, localRay, objectFrame, objectPoly, PolyPicker, setEditSelection, startSculpt
} from './mesh-edit'
import { brushScale } from './lens'
import { faceStarts, polyEdges, renderGeometry, scalePoly, type PolyMesh } from './poly'
import type { SceneLayer } from './scene-layer'
import { SCULPT_BRUSHES, SculptView, type SculptBrush, type Sculptor } from './sculpt'
import { activeScene, selectNode, threeState } from './state'

/** What edit mode knows about the object it shows. */
export interface EditCache {
  scene: SceneLayer
  id: string
  key: string
  mesh: PolyMesh
  picker: PolyPicker
  edges: Uint32Array
  toWorld: Matrix4
  toLocal: Matrix4
}

interface EditDrag {
  cache: EditCache
  plane: Plane
  from: Vector3
  by: Vector3
  moved: boolean
  view: { geometry: import('three').BufferGeometry } | null
}

/** G, R or S in edit mode: the selection follows the pointer until a click or Enter. */
interface Modal {
  kind: 'move' | 'rotate' | 'scale'
  cache: EditCache
  sel: EditSelection
  /** Selection centre in the object's own pixels, and on the canvas. */
  centre: Vector3
  centreDoc: { x: number; y: number }
  start: { x: number; y: number }
  pointer: { x: number; y: number }
  axis: 'x' | 'y' | 'z' | null
  typed: string
  op: EditOp | null
  view: { geometry: import('three').BufferGeometry } | null
  preview: Float32Array | null
}

interface SculptCache {
  scene: SceneLayer
  id: string
  key: string
  sculptor: Sculptor
  cage: PolyMesh | null
}

const keyOf = (scene: SceneLayer, id: string): string => {
  const o = scene.getObject(id)
  return o ? JSON.stringify([o.mesh, o.multires, o.shape, o.size, o.position, o.rotation, o.modifiers?.length ?? 0, o.round ?? 0]) : ''
}

/** The edge of a face nearest a point on it, as its two ends. */
function nearestEdge(m: PolyMesh, corners: number[], p: Vector3): number[] {
  const at = (v: number): Vector3 => new Vector3(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2]), line = new Line3(), q = new Vector3()
  let best = [corners[0], corners[1]], bestD = Infinity
  corners.forEach((a, i) => {
    const b = corners[(i + 1) % corners.length], d = line.set(at(a), at(b)).closestPointToPoint(p, true, q).distanceTo(p)
    if (d < bestD) {
      bestD = d
      best = [a, b]
    }
  })
  return best
}

const err = (e: unknown): string => (e instanceof Error ? e.message : String(e))

class MeshModes {
  private edit: EditCache | null = null
  private editDrag: EditDrag | null = null
  private sculpt: SculptCache | null = null
  private live: SculptView | null = null
  private brushAt: { x: number; y: number; r: number } | null = null
  private busy = false
  /** Where the pointer last was over the model in edit mode: Ctrl+R cuts there. */
  private hoverAt: { scene: SceneLayer; id: string; face: number; point: Vector3 } | null = null
  /** The pointer in document pixels, for G, R and S. */
  private pointer: { x: number; y: number } | null = null
  private modal: Modal | null = null

  /** The object edit and sculpt work on: the one clicked, or the selected one. */
  private target(e: ToolPointer): { scene: SceneLayer; id: string } | null {
    const scene = activeScene()
    if (!scene) return null
    // In the 3D space the mode was turned on for one object, and stays with it.
    const id = scene.lens ? threeState().selectedId : scene.pick(e.x, e.y) ?? threeState().selectedId
    if (!id || !scene.getObject(id)) return null
    if (scene.isLocked(id)) {
      ui().toast('That object is locked.')
      return null
    }
    return { scene, id }
  }

  // ── Edit mode ────────────────────────────────────────────────────────────

  editCache(scene: SceneLayer, id: string): EditCache | null {
    const key = keyOf(scene, id)
    if (this.edit && this.edit.scene === scene && this.edit.id === id && this.edit.key === key) return this.edit
    const o = scene.getObject(id)
    if (!o || this.wontDo === `${id}|${key}`) return null
    try {
      const { mesh, cage } = objectPoly(scene, o)
      const m = cage ?? mesh
      const e = polyEdges(m)
      const edges = new Uint32Array(e.count * 2)
      for (let i = 0; i < e.count; i++) {
        edges[i * 2] = e.a[i]
        edges[i * 2 + 1] = e.b[i]
      }
      const { toWorld, toLocal } = objectFrame(scene, id)
      this.edit = { scene, id, key, mesh: m, picker: new PolyPicker(m), edges, toWorld, toLocal }
      return this.edit
    } catch (e) {
      // Said once: what shows the edges asks again with every picture.
      this.wontDo = `${id}|${key}`
      ui().toast(err(e))
      return null
    }
  }
  private wontDo = ''

  /** The selection on show. */
  selection(c: EditCache): EditSelection {
    const o = c.scene.getObject(c.id)
    return o ? editSelection(o) : { verts: new Set(), faces: new Set() }
  }

  private setSelection(c: EditCache, sel: EditSelection): void {
    const o = c.scene.getObject(c.id)
    if (!o) return
    setEditSelection(o, sel)
    // The panel says how much is picked.
    threeState().bump()
  }

  editDown(e: ToolPointer): void {
    if (this.modal) {
      if (e.button === 2) this.cancelModal()
      else this.confirmModal()
      return
    }
    const t = this.target(e)
    if (!t) {
      ui().toast('Press on a 3D object to edit its faces.')
      return
    }
    if (threeState().selectedId !== t.id) selectNode(t.id)
    const c = this.editCache(t.scene, t.id)
    if (!c) return
    const ray = localRay(t.scene, c.toLocal, e.x, e.y)
    const hit = c.picker.pick(ray)
    const sel = this.selection(c)
    const mode = threeState().editPick
    if (!hit) {
      if (!e.shift) this.setSelection(c, { verts: new Set(), faces: new Set() })
      editor.invalidateOverlay()
      return
    }
    // Alt+click picks the loop through the face, across the edge nearest the click.
    if (e.alt) {
      try {
        const loop: EditOp = { op: 'select', loop: { face: hit.face, point: [hit.point.x, hit.point.y, hit.point.z], edges: mode !== 'faces' } }
        const next = runEdits(c.mesh, e.shift ? [loop, { op: 'select', extend: true }] : [loop]).sel
        if (e.shift) {
          for (const v of sel.verts) next.verts.add(v)
          for (const f of sel.faces) next.faces.add(f)
        }
        this.setSelection(c, next)
      } catch (x) {
        ui().toast(err(x))
      }
      editor.invalidateOverlay()
      return
    }
    const starts = faceStarts(c.mesh)
    const cornersOf = (f: number): number[] => Array.from(c.mesh.verts.subarray(starts[f], starts[f] + c.mesh.counts[f]))
    const points = mode === 'edges' ? nearestEdge(c.mesh, cornersOf(hit.face), hit.point) : [hit.vertex]
    const already = mode === 'faces' ? sel.faces.has(hit.face) : points.every((v) => sel.verts.has(v))
    if (e.shift) {
      const next = { verts: new Set(sel.verts), faces: new Set(sel.faces) }
      if (mode === 'faces') {
        if (already) {
          next.faces.delete(hit.face)
          const keep = new Set<number>()
          for (const f of next.faces) for (const v of cornersOf(f)) keep.add(v)
          for (const v of cornersOf(hit.face)) if (!keep.has(v)) next.verts.delete(v)
        } else {
          next.faces.add(hit.face)
          for (const v of cornersOf(hit.face)) next.verts.add(v)
        }
      } else {
        for (const v of points) if (already) next.verts.delete(v); else next.verts.add(v)
        next.faces = facesOfVerts(c.mesh, next.verts, starts)
      }
      this.setSelection(c, next)
      editor.invalidateOverlay()
      return
    }
    if (!already) {
      this.setSelection(c, mode === 'faces' ? { faces: new Set([hit.face]), verts: new Set(cornersOf(hit.face)) } : { faces: new Set(), verts: new Set(points) })
    }
    // Dragging moves the selection across a plane facing the view.
    const camDir = ray.direction.clone()
    this.editDrag = { cache: c, plane: new Plane().setFromNormalAndCoplanarPoint(camDir.negate(), hit.point), from: hit.point, by: new Vector3(), moved: false, view: null }
    editor.invalidateOverlay()
  }

  editMove(e: ToolPointer): void {
    const d = this.editDrag
    if (!d) return
    const r = localRay(d.cache.scene, d.cache.toLocal, e.x, e.y)
    const p = new Ray(r.origin, r.direction).intersectPlane(d.plane, new Vector3())
    if (!p) return
    d.by.copy(p).sub(d.from)
    if (!d.moved && d.by.length() < 1) return
    d.moved = true
    // Show the move live: the selected vertices shifted, drawn in the object's unit frame.
    const sel = this.selection(d.cache)
    const m = { ...d.cache.mesh, pos: d.cache.mesh.pos.slice() }
    for (const v of sel.verts) {
      m.pos[v * 3] += d.by.x
      m.pos[v * 3 + 1] += d.by.y
      m.pos[v * 3 + 2] += d.by.z
    }
    const o = d.cache.scene.getObject(d.cache.id)!
    const g = renderGeometry(scalePoly(m, 1 / Math.max(0.5, o.size.w), 1 / Math.max(0.5, o.size.h), 1 / Math.max(0.5, o.size.d)))
    g.userData.shared = true
    const old = d.view?.geometry
    d.view = { geometry: g }
    d.cache.scene.setLiveGeometry(d.cache.id, g)
    old?.dispose()
    editor.invalidateOverlay()
  }

  editUp(): void {
    const d = this.editDrag
    this.editDrag = null
    if (!d) return
    if (!d.moved) return
    const sel = this.selection(d.cache)
    const by = [d.by.x, d.by.y, d.by.z] as [number, number, number]
    const falloff = threeState().editFalloff
    void this.run(d.cache.scene, d.cache.id, [{ op: 'move', by, ...(falloff > 0 ? { proportional: falloff } : {}) }], 'Move vertices', sel).finally(() => {
      d.cache.scene.setLiveGeometry(d.cache.id, null)
      d.view?.geometry.dispose()
    })
  }

  /** Runs edits on an object from the panel or a drag, keeping the shown selection. */
  async run(scene: SceneLayer, id: string, ops: Parameters<typeof editObject>[2], label: string, sel?: EditSelection): Promise<boolean> {
    if (this.busy) return false
    this.busy = true
    try {
      const o = scene.getObject(id)
      if (o && sel) setEditSelection(o, sel)
      await editObject(scene, id, ops, label)
      editor.invalidateOverlay()
      return true
    } catch (e) {
      ui().toast(err(e))
      return false
    } finally {
      this.busy = false
    }
  }

  /** Remembers the face under the pointer, for shortcuts that act where you point. */
  editHover(e: ToolPointer): void {
    this.pointer = { x: e.x, y: e.y }
    if (this.modal) {
      this.modal.pointer = { x: e.x, y: e.y }
      this.updateModal()
      return
    }
    const scene = activeScene()
    const id = threeState().selectedId
    if (!scene || !id || !scene.getObject(id)) {
      this.hoverAt = null
      return
    }
    const c = this.editCache(scene, id)
    const hit = c?.picker.pick(localRay(scene, c.toLocal, e.x, e.y))
    this.hoverAt = c && hit ? { scene, id, face: hit.face, point: hit.point.clone() } : null
  }

  // ── For the 3D space, which has moves of its own (space/shape-job.ts) ─────

  /** A click in the space: picks, but doesn't start a drag. */
  editClick(e: ToolPointer): void {
    this.editDown(e)
    this.editDrag = null
  }

  /** The object being edited, its faces and what is picked, with a change on its way in place of them. */
  editing(scene: SceneLayer): { cache: EditCache; mesh: PolyMesh; sel: EditSelection } | null {
    const id = threeState().selectedId
    const c = id && scene.getObject(id) ? this.editCache(scene, id) : null
    if (!c) return null
    const t = this.trial?.cache === c ? this.trial : null
    return { cache: c, mesh: t?.mesh ?? c.mesh, sel: t?.sel ?? this.selection(c) }
  }

  /** Where the pointer is on the model, in its own pixels. */
  editPoint(scene: SceneLayer, x: number, y: number): { face: number; point: Vector3 } | null {
    const c = this.editing(scene)?.cache
    return c ? c.picker.pick(localRay(scene, c.toLocal, x, y)) : null
  }

  private trial: { cache: EditCache; mesh: PolyMesh; sel: EditSelection; geometry: import('three').BufferGeometry } | null = null

  /** Shows a change before it is made; null puts back what was there. */
  tryOn(c: EditCache, changed: { mesh: PolyMesh; sel: EditSelection } | null): void {
    const old = this.trial, o = c.scene.getObject(c.id)
    if (changed && o) {
      const geometry = renderGeometry(scalePoly(changed.mesh, 1 / Math.max(0.5, o.size.w), 1 / Math.max(0.5, o.size.h), 1 / Math.max(0.5, o.size.d)))
      geometry.userData.shared = true
      this.trial = { cache: c, ...changed, geometry }
      c.scene.setLiveGeometry(c.id, geometry)
    } else if (old) {
      this.trial = null
      c.scene.setLiveGeometry(c.id, null)
    }
    old?.geometry.dispose()
  }

  /** Picks faces, edges or points, as a box or a circle over the model does. */
  pickMany(c: EditCache, verts: Iterable<number>, faces: Iterable<number>, how: 'only' | 'add' | 'take'): void {
    const sel = this.selection(c), next = how === 'only' ? { verts: new Set<number>(), faces: new Set<number>() } : { verts: new Set(sel.verts), faces: new Set(sel.faces) }
    const starts = faceStarts(c.mesh), corners = (f: number): Uint32Array => c.mesh.verts.subarray(starts[f], starts[f + 1])
    if (how === 'take') {
      for (const f of faces) next.faces.delete(f)
      for (const v of verts) next.verts.delete(v)
      if (threeState().editPick === 'faces') {
        next.verts.clear()
        for (const f of next.faces) for (const v of corners(f)) next.verts.add(v)
      }
    } else {
      for (const v of verts) next.verts.add(v)
      for (const f of faces) {
        next.faces.add(f)
        for (const v of corners(f)) next.verts.add(v)
      }
    }
    // Points and edges take a face along once all its corners are picked.
    if (threeState().editPick !== 'faces') next.faces = facesOfVerts(c.mesh, next.verts, starts)
    this.setSelection(c, next)
    editor.invalidateOverlay()
  }

  // ── G, R and S ───────────────────────────────────────────────────────────

  private startModal(kind: Modal['kind']): boolean {
    const scene = activeScene()
    const id = threeState().selectedId
    if (!scene || !id || !scene.getObject(id) || !this.pointer) return false
    const c = this.editCache(scene, id)
    if (!c) return false
    const sel = this.selection(c)
    if (!sel.verts.size) {
      ui().toast('Pick faces or points first.')
      return true
    }
    const centre = new Vector3()
    for (const v of sel.verts) centre.add(new Vector3(c.mesh.pos[v * 3], c.mesh.pos[v * 3 + 1], c.mesh.pos[v * 3 + 2]))
    centre.multiplyScalar(1 / sel.verts.size)
    const q = scene.worldToCanvas(centre.clone().applyMatrix4(c.toWorld))
    this.modal = { kind, cache: c, sel, centre, centreDoc: { x: q.x, y: q.y }, start: { ...this.pointer }, pointer: { ...this.pointer }, axis: null, typed: '', op: null, view: null, preview: null }
    this.updateModal()
    return true
  }

  /** The edit the pointer, axis and typed number describe now. */
  private modalOp(md: Modal): EditOp | null {
    const { scene, toLocal } = md.cache
    const falloff = threeState().editFalloff
    const extra = falloff > 0 ? { proportional: falloff } : {}
    const typed = md.typed && md.typed !== '-' && md.typed !== '.' ? Number(md.typed) : null
    const ax = md.axis
    const unit = (a: 'x' | 'y' | 'z'): [number, number, number] => [a === 'x' ? 1 : 0, a === 'y' ? 1 : 0, a === 'z' ? 1 : 0]
    const viewDir = localRay(scene, toLocal, md.centreDoc.x, md.centreDoc.y).direction.clone().normalize()
    if (md.kind === 'move') {
      if (typed !== null && Number.isFinite(typed)) {
        const u = unit(ax ?? 'x')
        return { op: 'move', by: [u[0] * typed, u[1] * typed, u[2] * typed], ...extra }
      }
      // Across a plane through the centre facing the view, then kept to the axis.
      const plane = new Plane().setFromNormalAndCoplanarPoint(viewDir.clone().negate(), md.centre)
      const hit = (p: { x: number; y: number }): Vector3 | null => {
        const r = localRay(scene, toLocal, p.x, p.y)
        return new Ray(r.origin, r.direction).intersectPlane(plane, new Vector3())
      }
      const a = hit(md.start), b = hit(md.pointer)
      if (!a || !b) return null
      const d = b.sub(a)
      if (ax) {
        // Along an axis: how far the pointer went along that axis's line on screen.
        const s0 = scene.worldToCanvas(md.centre.clone().applyMatrix4(md.cache.toWorld))
        const s1 = scene.worldToCanvas(md.centre.clone().add(new Vector3(...unit(ax))).applyMatrix4(md.cache.toWorld))
        const sx = s1.x - s0.x, sy = s1.y - s0.y
        const len2 = sx * sx + sy * sy
        if (len2 < 1e-6) return { op: 'move', by: unit(ax).map((x) => x * d[ax]) as [number, number, number], ...extra }
        const t = ((md.pointer.x - md.start.x) * sx + (md.pointer.y - md.start.y) * sy) / len2
        return { op: 'move', by: unit(ax).map((x) => x * t) as [number, number, number], ...extra }
      }
      return { op: 'move', by: [d.x, d.y, d.z], ...extra }
    }
    if (md.kind === 'rotate') {
      const ang = (p: { x: number; y: number }): number => Math.atan2(p.y - md.centreDoc.y, p.x - md.centreDoc.x)
      let deg = typed !== null && Number.isFinite(typed) ? typed : ((ang(md.pointer) - ang(md.start)) * 180) / Math.PI
      if (!(typed !== null && Number.isFinite(typed))) deg = ((deg + 540) % 360) - 180
      // Screen angles run clockwise (y down); turning about the view axis follows the pointer.
      const around = ax ? new Vector3(...unit(ax)) : viewDir.clone().negate()
      const facing = around.dot(viewDir.clone().negate()) >= 0 ? -1 : 1
      const d = typed !== null && Number.isFinite(typed) ? deg : deg * facing
      return { op: 'rotate', around: [around.x, around.y, around.z], degrees: d, ...extra }
    }
    const dist = (p: { x: number; y: number }): number => Math.hypot(p.x - md.centreDoc.x, p.y - md.centreDoc.y)
    const k = typed !== null && Number.isFinite(typed) ? typed : dist(md.pointer) / Math.max(1, dist(md.start))
    const by: [number, number, number] = ax ? [ax === 'x' ? k : 1, ax === 'y' ? k : 1, ax === 'z' ? k : 1] : [k, k, k]
    return { op: 'scale', by, ...extra }
  }

  private updateModal(): void {
    const md = this.modal
    if (!md) return
    md.op = this.modalOp(md)
    if (!md.op) return
    try {
      const m = runEdits(md.cache.mesh, [md.op], md.sel).mesh
      md.preview = m.pos
      const o = md.cache.scene.getObject(md.cache.id)!
      const g = renderGeometry(scalePoly(m, 1 / Math.max(0.5, o.size.w), 1 / Math.max(0.5, o.size.h), 1 / Math.max(0.5, o.size.d)))
      g.userData.shared = true
      const old = md.view?.geometry
      md.view = { geometry: g }
      md.cache.scene.setLiveGeometry(md.cache.id, g)
      old?.dispose()
    } catch {
      /* an unfinished number: keep the last picture */
    }
    editor.invalidateOverlay()
  }

  private endModal(): Modal | null {
    const md = this.modal
    this.modal = null
    if (!md) return null
    md.cache.scene.setLiveGeometry(md.cache.id, null)
    md.view?.geometry.dispose()
    editor.invalidateOverlay()
    return md
  }

  cancelModal(): boolean {
    return !!this.endModal()
  }

  confirmModal(): void {
    const md = this.modal
    if (!md) return
    const op = md.op
    const label = md.kind === 'move' ? 'Move' : md.kind === 'rotate' ? 'Rotate' : 'Scale'
    // Keep the preview up until the edit lands, so the model doesn't flick back.
    this.modal = null
    if (!op) {
      this.modal = md
      this.endModal()
      return
    }
    void this.run(md.cache.scene, md.cache.id, [op], label, md.sel).finally(() => {
      md.cache.scene.setLiveGeometry(md.cache.id, null)
      md.view?.geometry.dispose()
      editor.invalidateOverlay()
    })
  }

  /** Keys while G, R or S is under way. */
  private modalKey(e: KeyboardEvent): boolean {
    const md = this.modal!
    const k = e.key.toLowerCase()
    if (e.key === 'Escape') return this.cancelModal()
    if (e.key === 'Enter') {
      this.confirmModal()
      return true
    }
    if (k === 'x' || k === 'y' || k === 'z') md.axis = md.axis === k ? null : k
    else if (/^[0-9]$/.test(e.key) || (e.key === '.' && !md.typed.includes('.'))) md.typed += e.key
    else if (e.key === '-') md.typed = md.typed.startsWith('-') ? md.typed.slice(1) : '-' + md.typed
    else if (e.key === 'Backspace') md.typed = md.typed.slice(0, -1)
    else if (k === 'g' || k === 'r' || k === 's') {
      const kind = k === 'g' ? 'move' : k === 'r' ? 'rotate' : 'scale'
      if (kind !== md.kind) {
        md.kind = kind
        md.typed = ''
      }
    } else return true
    this.updateModal()
    return true
  }

  /** What G, R or S is doing, for the canvas. */
  modalStatus(): string | null {
    const md = this.modal
    if (!md || !md.op) return md ? 'Move the pointer' : null
    const o = md.op as { by?: [number, number, number] | number; degrees?: number }
    const along = md.axis ? ` along ${md.axis}` : ''
    const typed = md.typed ? ` (typed ${md.typed})` : ''
    if (md.kind === 'move' && Array.isArray(o.by)) return `Move${along}: ${o.by.map((x) => Math.round(x * 10) / 10).join(', ')} px${typed} · X Y Z axis, numbers, Enter or click, Esc`
    if (md.kind === 'rotate') return `Rotate${md.axis ? ` about ${md.axis}` : ''}: ${Math.round((o.degrees ?? 0) * 10) / 10}°${typed} · X Y Z axis, numbers, Enter or click, Esc`
    const k = Array.isArray(o.by) ? o.by.find((x) => x !== 1) ?? 1 : o.by ?? 1
    return `Scale${along}: ${Math.round(Number(k) * 1000) / 1000}×${typed} · X Y Z axis, numbers, Enter or click, Esc`
  }

  /** Edit and sculpt shortcuts, Blender's where they fit. True when the key was used. */
  key(e: KeyboardEvent): boolean {
    if (this.modal) return this.modalKey(e)
    const st = threeState()
    const ctrl = e.ctrlKey || e.metaKey
    const k = e.key.toLowerCase()
    if (st.mode === 'sculpt' || st.mode === 'weights') {
      const sc = st.sculpt
      if (k === '[' || k === ']') {
        const up = k === ']'
        if (e.shiftKey) st.set({ sculpt: { ...sc, strength: Math.round(Math.max(0.05, Math.min(1, sc.strength + (up ? 0.05 : -0.05))) * 100) / 100 } })
        else st.set({ sculpt: { ...sc, radius: Math.round(Math.max(2, Math.min(400, sc.radius * (up ? 1.15 : 1 / 1.15)))) } })
        if (this.brushAt) this.brushAt.r = threeState().sculpt.radius
        editor.invalidateOverlay()
        return true
      }
      if (ctrl || e.altKey || st.mode === 'weights') return false
      const keys: Record<string, SculptBrush> = { x: 'draw', c: 'clay', i: 'inflate', g: 'grab', s: 'smooth', p: 'pinch', k: 'snake_hook', m: 'mask', t: 'flatten' }
      const brush = e.shiftKey ? ({ c: 'crease', t: 'flatten', s: 'smooth' } as Record<string, SculptBrush>)[k] : keys[k]
      if (brush && SCULPT_BRUSHES.some((b) => b.id === brush)) {
        st.set({ sculpt: { ...sc, brush } })
        ui().toast(`Brush: ${SCULPT_BRUSHES.find((b) => b.id === brush)!.label}`)
        return true
      }
      return false
    }
    if (st.mode !== 'edit') return false
    const scene = activeScene()
    const id = st.selectedId
    if (!scene || !id || !scene.getObject(id)) return false
    const o = scene.getObject(id)!
    const picked = (): boolean => {
      const s = editSelection(o)
      if (s.faces.size || s.verts.size) return true
      ui().toast('Pick faces or points first.')
      return false
    }
    const go = (ops: EditOp[], label: string, needs = true): boolean => {
      if (needs && !picked()) return true
      void this.run(scene, id, ops, label)
      return true
    }
    const amount = st.editAmount
    if (ctrl && k === 'r') {
      const h = this.hoverAt
      if (h && h.scene === scene && h.id === id) return go([{ op: 'loop_cut', face: h.face, point: [h.point.x, h.point.y, h.point.z] }], 'Loop cut', false)
      return go([{ op: 'loop_cut' }], 'Loop cut', false)
    }
    if (ctrl && k === 'b') return go([{ op: 'bevel', width: amount, segments: e.shiftKey ? 1 : 3 }], 'Bevel')
    if (ctrl && k === 'i') return go([{ op: 'select', invert: true }], 'Invert selection', false)
    if (ctrl && (e.key === '=' || e.key === '+')) return go([{ op: 'select', grow: 1 }], 'Grow selection')
    if (ctrl && e.key === '-') return go([{ op: 'select', shrink: 1 }], 'Shrink selection')
    if (ctrl) return false
    if (k === 'a' && e.altKey) return go([{ op: 'select', none: true }], 'Select none', false)
    if (e.altKey) return false
    if (k === 'a') return go([{ op: 'select', all: true }], 'Select all', false)
    if (k === 'e') return go([{ op: 'extrude', distance: amount }], 'Extrude')
    if (k === 'i') return go([{ op: 'inset', thickness: amount }], 'Inset')
    if (k === 'm') return go([{ op: 'merge' }], 'Merge')
    if (k === 'f') return go([{ op: 'fill' }], 'Fill holes', false)
    if (k === 'x' || e.key === 'Delete') return go([{ op: 'delete' }], 'Delete faces')
    if (k === 'g') return this.startModal('move')
    if (k === 'r') return this.startModal('rotate')
    if (k === 's') return this.startModal('scale')
    if (k === '1' || k === '2' || k === '3') {
      st.set({ editPick: k === '1' ? 'verts' : k === '2' ? 'edges' : 'faces' })
      return true
    }
    return false
  }

  // ── Sculpt mode ──────────────────────────────────────────────────────────

  private sculptCache(scene: SceneLayer, id: string): SculptCache | null {
    const shapeKey = threeState().sculptKey
    const key = `${keyOf(scene, id)}|${shapeKey ?? ''}`
    if (this.sculpt && this.sculpt.scene === scene && this.sculpt.id === id && this.sculpt.key === key) return this.sculpt
    try {
      const { sculptor, cage } = startSculpt(scene, id, shapeKey)
      this.sculpt = { scene, id, key, sculptor, cage }
      return this.sculpt
    } catch (e) {
      ui().toast(err(e))
      return null
    }
  }

  private settings(c: SculptCache, e: ToolPointer): ReturnType<typeof brushSettings> {
    const t = threeState().sculpt
    const o = c.scene.getObject(c.id)!
    // The brush is sized on screen: canvas pixels, at the object's depth roughly the object's own pixels.
    const px = brushScale(c.scene, c.id, e.x, e.y)
    const s = brushSettings({ brush: t.brush, radius: t.radius * px, strength: t.strength, invert: t.invert !== (e.button === 2 || e.alt), symmetry: t.symmetry, ...(t.detail > 0 && !c.cage ? { detail: t.detail * px } : {}) }, Math.max(o.size.w, o.size.h, o.size.d))
    if (e.shift && t.brush !== 'smooth' && t.brush !== 'mask') s.brush = 'smooth'
    return s
  }

  sculptDown(e: ToolPointer): void {
    const t = this.target(e)
    if (!t) {
      ui().toast('Press on a 3D object to sculpt it.')
      return
    }
    if (threeState().selectedId !== t.id) selectNode(t.id)
    const c = this.sculptCache(t.scene, t.id)
    if (!c) return
    const { toLocal } = objectFrame(t.scene, t.id)
    if (!c.sculptor.begin(this.settings(c, e), localRay(t.scene, toLocal, e.x, e.y, e.pressure || 1))) return
    const o = t.scene.getObject(t.id)!
    this.live = new SculptView(c.sculptor, new Vector3(o.size.w, o.size.h, o.size.d))
    t.scene.setLiveGeometry(t.id, this.live.geometry)
    this.sculptDrag = { cache: c, toLocal }
  }

  private sculptDrag: { cache: SculptCache; toLocal: Matrix4 } | null = null

  sculptMove(e: ToolPointer): void {
    const d = this.sculptDrag
    this.brushAt = { x: e.x, y: e.y, r: threeState().sculpt.radius }
    if (!d || !this.live) {
      editor.invalidateOverlay()
      return
    }
    d.cache.sculptor.drag(localRay(d.cache.scene, d.toLocal, e.x, e.y, e.pressure || 1))
    this.live.update()
    d.cache.scene.requestRender()
    editor.invalidateOverlay()
  }

  sculptHover(e: ToolPointer): void {
    this.brushAt = { x: e.x, y: e.y, r: threeState().sculpt.radius }
    editor.invalidateOverlay()
  }

  sculptUp(): void {
    const d = this.sculptDrag
    this.sculptDrag = null
    if (!d) return
    const c = d.cache
    c.sculptor.end()
    const o = c.scene.getObject(c.id)
    const before = o && JSON.stringify(o.position)
    try {
      const brush = threeState().sculpt.brush
      const shapeKey = threeState().sculptKey
      if (shapeKey) {
        // Into a shape key: the next stroke starts from the key's new shape.
        commitShapeKey(c.scene, c.id, c.sculptor, shapeKey, true)
        this.sculpt = null
      } else {
        const { dropped } = commitSculpt(c.scene, c.id, c.sculptor, c.cage, `Sculpt (${brush.replace('_', ' ')})`)
        if (dropped.length) ui().toast(`Sculpting dropped ${dropped.join(', ')}.`)
        const now = c.scene.getObject(c.id)
        // The sculptor's space is around the old centre: keep it only while the centre stays put.
        if (now && JSON.stringify(now.position) === before && !c.sculptor.topologyChanged) c.key = `${keyOf(c.scene, c.id)}|`
        else this.sculpt = null
      }
    } catch (e) {
      ui().toast(err(e))
      this.sculpt = null
    }
    c.scene.setLiveGeometry(c.id, null)
    this.live?.dispose()
    this.live = null
    editor.invalidateOverlay()
  }

  active(): boolean {
    return !!(this.editDrag || this.sculptDrag)
  }

  cancel(): boolean {
    if (this.modal) return this.cancelModal()
    if (this.editDrag) {
      const d = this.editDrag
      this.editDrag = null
      d.cache.scene.setLiveGeometry(d.cache.id, null)
      d.view?.geometry.dispose()
      editor.invalidateOverlay()
      return true
    }
    return false
  }

  // ── Overlay ──────────────────────────────────────────────────────────────

  overlay(ctx: CanvasRenderingContext2D): void {
    const mode = threeState().mode
    const scene = activeScene()
    // The space draws the edges on the graphics card, hidden where the model hides them, and its own brush ring.
    if (!scene || scene.lens) return
    if (mode === 'sculpt' && this.brushAt) {
      const s = editor.docToScreen(this.brushAt.x, this.brushAt.y)
      const r = this.brushAt.r * editor.view.zoom
      ctx.save()
      ctx.lineWidth = 1.5
      ctx.strokeStyle = 'rgba(0,0,0,0.5)'
      ctx.beginPath()
      ctx.arc(s.x, s.y, r + 1, 0, Math.PI * 2)
      ctx.stroke()
      ctx.strokeStyle = threeState().sculpt.invert ? 'rgba(120,190,255,0.95)' : 'rgba(255,255,255,0.95)'
      ctx.beginPath()
      ctx.arc(s.x, s.y, r, 0, Math.PI * 2)
      ctx.stroke()
      ctx.restore()
      return
    }
    if (mode !== 'edit') return
    const id = threeState().selectedId
    if (!id || !scene.getObject(id)) return
    const c = this.editCache(scene, id)
    if (!c) return
    const md = this.modal?.cache === c ? this.modal : null
    const m = md?.preview ? { ...c.mesh, pos: md.preview } : c.mesh
    const d = this.editDrag
    const sel = this.selection(c)
    const n = m.pos.length / 3
    // Each vertex on screen, moved along with a drag in progress.
    const sx = new Float32Array(n), sy = new Float32Array(n)
    const p = new Vector3()
    for (let v = 0; v < n; v++) {
      p.set(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2])
      if (d?.moved && sel.verts.has(v)) p.add(d.by)
      p.applyMatrix4(c.toWorld)
      const q = scene.worldToCanvas(p)
      const s = editor.docToScreen(q.x, q.y)
      sx[v] = s.x
      sy[v] = s.y
    }
    ctx.save()
    const starts = faceStarts(m)
    if (sel.faces.size) {
      ctx.fillStyle = 'rgba(255,150,40,0.28)'
      for (const f of sel.faces) {
        ctx.beginPath()
        for (let k = 0; k < m.counts[f]; k++) {
          const v = m.verts[starts[f] + k]
          if (k === 0) ctx.moveTo(sx[v], sy[v])
          else ctx.lineTo(sx[v], sy[v])
        }
        ctx.closePath()
        ctx.fill()
      }
    }
    if (c.edges.length / 2 <= 60000) {
      ctx.lineWidth = 1
      ctx.strokeStyle = 'rgba(20,20,20,0.45)'
      ctx.beginPath()
      for (let i = 0; i < c.edges.length; i += 2) {
        const a = c.edges[i], b = c.edges[i + 1]
        ctx.moveTo(sx[a], sy[a])
        ctx.lineTo(sx[b], sy[b])
      }
      ctx.stroke()
      ctx.strokeStyle = 'rgba(255,255,255,0.35)'
      ctx.stroke()
      const crease = c.mesh.crease
      if (crease) {
        // Creased edges, darker the sharper.
        ctx.lineWidth = 2
        for (let i = 0; i < crease.w.length; i++) {
          const a = crease.e[i * 2], b = crease.e[i * 2 + 1]
          ctx.strokeStyle = `rgba(40,110,210,${0.35 + 0.6 * crease.w[i]})`
          ctx.beginPath()
          ctx.moveTo(sx[a], sy[a])
          ctx.lineTo(sx[b], sy[b])
          ctx.stroke()
        }
      }
      ctx.strokeStyle = 'rgba(255,160,50,0.95)'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      for (let i = 0; i < c.edges.length; i += 2) {
        const a = c.edges[i], b = c.edges[i + 1]
        if (!sel.verts.has(a) || !sel.verts.has(b)) continue
        ctx.moveTo(sx[a], sy[a])
        ctx.lineTo(sx[b], sy[b])
      }
      ctx.stroke()
    }
    ctx.fillStyle = 'rgba(255,170,60,1)'
    for (const v of sel.verts) ctx.fillRect(sx[v] - 2.5, sy[v] - 2.5, 5, 5)
    if (md) {
      // The axis being kept to, through the centre, and what the move is.
      const c0 = editor.docToScreen(md.centreDoc.x, md.centreDoc.y)
      if (md.axis) {
        const far = scene.worldToCanvas(md.centre.clone().add(new Vector3(md.axis === 'x' ? 1 : 0, md.axis === 'y' ? 1 : 0, md.axis === 'z' ? 1 : 0)).applyMatrix4(c.toWorld))
        const f = editor.docToScreen(far.x, far.y)
        const dx = f.x - c0.x, dy = f.y - c0.y
        const l = Math.hypot(dx, dy) || 1
        ctx.strokeStyle = { x: 'rgba(230,80,80,0.9)', y: 'rgba(110,190,80,0.9)', z: 'rgba(80,140,230,0.9)' }[md.axis]
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(c0.x - (dx / l) * 4000, c0.y - (dy / l) * 4000)
        ctx.lineTo(c0.x + (dx / l) * 4000, c0.y + (dy / l) * 4000)
        ctx.stroke()
      }
      if (md.kind !== 'move') {
        const p1 = editor.docToScreen(md.pointer.x, md.pointer.y)
        ctx.setLineDash([4, 4])
        ctx.strokeStyle = 'rgba(20,20,20,0.6)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(c0.x, c0.y)
        ctx.lineTo(p1.x, p1.y)
        ctx.stroke()
        ctx.setLineDash([])
      }
      const text = this.modalStatus()
      if (text) {
        ctx.font = '12px "Instrument Sans Variable", system-ui, sans-serif'
        const w = ctx.measureText(text).width
        ctx.fillStyle = 'rgba(20,20,20,0.78)'
        ctx.fillRect(10, 10, w + 16, 24)
        ctx.fillStyle = '#fff'
        ctx.fillText(text, 18, 26)
      }
    }
    ctx.restore()
  }
}

export const meshModes = new MeshModes()
