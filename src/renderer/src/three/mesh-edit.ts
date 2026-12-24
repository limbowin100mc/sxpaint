// Edit mode and sculpting on scene objects: turns an object into editable
// polygons, runs edits or brush strokes on them, and puts the result back as a
// model, as one undo step.
//
// Coordinates here are the object's own pixels around its centre, y up and z
// toward the viewer ("true space"): a 200 px cube runs from -100 to 100.

import { Euler, Matrix4, Ray, Vector3 } from 'three'
import { newId } from '../engine/geom'
import { addMesh, getMesh, type MeshAsset } from './mesh-store'
import { hasModifiers } from './modifiers'
import {
  boxCage, catmullClark, clonePoly, cylinderCage, faceCount, planeCage, polyBounds, polyFromFaces, polyFromGeometry, quadSphere,
  renderArrays, scalePoly, trisToQuads, triangulate, vertexCount, type PolyMesh
} from './poly'
import { meshBvh, voxelForFaces, voxelRemesh } from './remesh'
import type { SceneLayer } from './scene-layer'
import { Sculptor, SCULPT_BRUSHES, type BrushSettings, type SculptAxis, type SculptBrush, type SculptRay } from './sculpt'
import { commitSceneEdit } from './state'
import { EditError, emptySelection, runEdits, EDIT_OPS, type EditOp, type EditSelection } from './edit-ops'
import type { ObjectData } from './types'
import { SHAPE_FIELDS } from './uv-tools'

const bad = (msg: string): never => {
  throw new EditError(msg)
}

/** Edits that work on the whole model rather than a selection; handled here, not in edit-ops. */
export type ModelOp =
  | { op: 'remesh'; voxel?: number; faces?: number }
  | { op: 'retopo'; faces?: number }
  | { op: 'decimate'; ratio?: number; faces?: number }
  | { op: 'multires'; levels: number }
  | { op: 'apply_multires' }

export type MeshOp = EditOp | ModelOp
export const MESH_OPS = [...EDIT_OPS, 'remesh', 'retopo', 'decimate', 'multires', 'apply_multires']

// ── Object ↔ polygons ──────────────────────────────────────────────────────

const PRIMITIVE_CAGES = new Set(['cube', 'sphere', 'cylinder', 'cone', 'plane'])

/** The object's polygons in true space, and its multires cage if it has one. */
export function objectPoly(scene: SceneLayer, o: ObjectData): { mesh: PolyMesh; cage: PolyMesh | null } {
  const { w, h, d } = o.size
  const sx = Math.max(0.5, w), sy = Math.max(0.5, h), sz = Math.max(0.5, d)
  if (o.shape === 'mesh' && o.mesh) {
    const asset = getMesh(o.mesh)
    if (asset?.poly && !hasModifiers(o) && !o.deform) {
      const cageAsset = o.multires ? getMesh(o.multires.cage) : undefined
      return { mesh: scalePoly(asset.poly, sx, sy, sz), cage: cageAsset?.poly ? scalePoly(cageAsset.poly, sx, sy, sz) : null }
    }
  }
  const plain = !hasModifiers(o) && !o.deform && !(o.round && o.round > 0.5)
  if (plain && PRIMITIVE_CAGES.has(o.shape)) {
    switch (o.shape) {
      case 'cube':
        return { mesh: boxCage(sx, sy, sz), cage: null }
      case 'sphere':
        return { mesh: quadSphere(sx, sy, sz, 12), cage: null }
      case 'cylinder':
        return { mesh: cylinderCage(sx, sy, sz, 16), cage: null }
      case 'cone':
        return { mesh: cylinderCage(sx, sy, sz, 16, 0), cage: null }
      case 'plane':
        return { mesh: planeCage(sx, sy), cage: null }
    }
  }
  const drawn = scene.objectMesh(o.id) ?? bad(`"${o.name}" isn't built yet.`)
  const tris = (drawn.geometry.index ? drawn.geometry.index.count : drawn.geometry.getAttribute('position').count) / 3
  if (tris > 300_000) bad(`"${o.name}" has ${Math.round(tris / 1000)}k triangles: too many to edit. Decimate or remesh it first.`)
  // Weld closer than a hundredth of a pixel, then pair triangles back into quads.
  const m = polyFromGeometry(drawn.geometry, new Vector3(sx, sy, sz), 0.01, true)
  return { mesh: m, cage: null }
}

export interface CommitInfo {
  /** The faces changed (not only positions), so texture pictures and paint no longer fit. */
  topology: boolean
}

/**
 * The object patch that makes it show `mesh` (true space), refitting its size
 * and position to the new bounds. `cage` rides along in the same frame.
 */
export function polyPatch(o: ObjectData, mesh: PolyMesh, cage: PolyMesh | null, info: CommitInfo, levels?: number): { patch: Partial<ObjectData>; dropped: string[] } {
  if (!faceCount(mesh)) bad('That would leave the model with no faces.')
  const { min, max } = polyBounds(mesh)
  const dims = max.clone().sub(min).max(new Vector3(0.5, 0.5, 0.5))
  const centre = min.clone().add(max).multiplyScalar(0.5)
  const toUnit = (m: PolyMesh): PolyMesh => {
    const out = clonePoly(m)
    for (let i = 0; i < out.pos.length; i += 3) {
      out.pos[i] = (out.pos[i] - centre.x) / dims.x
      out.pos[i + 1] = (out.pos[i + 1] - centre.y) / dims.y
      out.pos[i + 2] = (out.pos[i + 2] - centre.z) / dims.z
    }
    if (out.nrm) for (let i = 0; i < out.nrm.length; i += 3) {
      const x = out.nrm[i] * dims.x, y = out.nrm[i + 1] * dims.y, z = out.nrm[i + 2] * dims.z
      const l = Math.hypot(x, y, z) || 1
      out.nrm[i] = x / l
      out.nrm[i + 1] = y / l
      out.nrm[i + 2] = z / l
    }
    return out
  }
  const r = renderArrays(mesh)
  const positions = new Float32Array(r.positions.length)
  const normals = new Float32Array(r.normals.length)
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] = (r.positions[i] - centre.x) / dims.x
    positions[i + 1] = (r.positions[i + 1] - centre.y) / dims.y
    positions[i + 2] = (r.positions[i + 2] - centre.z) / dims.z
    // Squashing to the unit box stretches normals the other way.
    const x = r.normals[i] * dims.x, y = r.normals[i + 1] * dims.y, z = r.normals[i + 2] * dims.z
    const l = Math.hypot(x, y, z) || 1
    normals[i] = x / l
    normals[i + 1] = y / l
    normals[i + 2] = z / l
  }
  const old = o.shape === 'mesh' && o.mesh ? getMesh(o.mesh) : undefined
  const asset: MeshAsset = { positions, normals, indices: r.indices, poly: toUnit(mesh), ...(r.uvs ? { uvs: r.uvs } : {}) }
  // A layout over texture tiles stays one: its coordinates run past 1.
  if (old?.tiles && r.uvs) asset.tiles = old.tiles
  const dropped: string[] = []
  const patch: Partial<ObjectData> = {}
  if (old && !info.topology && r.uvs) {
    // Same faces and texture coordinates: the model's pictures still fit.
    if (old.tileMaps) Object.assign(asset, { tileMaps: old.tileMaps, ...(old.occlusion ? { occlusion: true } : {}) })
    if (old.map) asset.map = old.map
    if (old.ormMap) Object.assign(asset, { ormMap: old.ormMap, ...(old.occlusion ? { occlusion: true } : {}) })
    if (old.normalMap) Object.assign(asset, { normalMap: old.normalMap, ...(old.normalScale ? { normalScale: old.normalScale } : {}) })
  } else if (old && (old.map || old.ormMap || old.normalMap || old.tileMaps)) {
    dropped.push('the model\'s texture pictures (the faces changed)')
    // Its colour was in the picture: fall back to grey rather than white.
    if ((old.map || old.tileMaps?.some((t) => t.map)) && o.color.toLowerCase() === '#ffffff') patch.color = '#c8c8c8'
  }
  if (old?.colors && !info.topology && !r.uvs) dropped.push('vertex colours')
  if (o.shapeKeys?.length && info.topology) {
    patch.shapeKeys = undefined
    dropped.push('shape keys (the faces changed)')
  }
  if (o.paint?.layers.length && (info.topology || !r.uvs)) {
    patch.paint = { ...(o.paint.size ? { size: o.paint.size } : {}), ...(o.paint.tiles && asset.tiles ? { tiles: o.paint.tiles } : {}), layers: o.paint.layers.filter((l) => !l.paint).map((l) => ({ ...l })) }
    if (o.paint.layers.some((l) => l.paint)) dropped.push('painted strokes (the faces changed: unwrap and paint again)')
  }
  for (const f of SHAPE_FIELDS) if (o[f] !== undefined) (patch as Record<string, unknown>)[f] = undefined
  patch.shape = 'mesh'
  patch.mesh = addMesh(asset)
  if (cage && levels) {
    const c = renderArrays(cage)
    const cp = new Float32Array(c.positions.length)
    for (let i = 0; i < cp.length; i += 3) {
      cp[i] = (c.positions[i] - centre.x) / dims.x
      cp[i + 1] = (c.positions[i + 1] - centre.y) / dims.y
      cp[i + 2] = (c.positions[i + 2] - centre.z) / dims.z
    }
    patch.multires = { cage: addMesh({ positions: cp, normals: c.normals, indices: c.indices, poly: toUnit(cage) }), levels }
  } else if (o.multires) patch.multires = undefined
  const { w, h, d } = o.size
  if (Math.abs(dims.x - w) > 0.01 || Math.abs(dims.y - h) > 0.01 || Math.abs(dims.z - d) > 0.01) patch.size = { w: dims.x, h: dims.y, d: dims.z }
  if (centre.length() > 0.01) {
    // The centre moved in the object's own frame: move the object to match (doc y runs down).
    const shift = centre.clone().applyEuler(new Euler(o.rotation.x, o.rotation.y, o.rotation.z, 'XYZ'))
    patch.position = { x: o.position.x + shift.x, y: o.position.y - shift.y, z: (o.position.z ?? 0) + shift.z }
  }
  return { patch, dropped }
}

function sameTopology(a: PolyMesh, b: PolyMesh): boolean {
  if (a === b) return true
  if (a.counts.length !== b.counts.length || a.verts.length !== b.verts.length || vertexCount(a) !== vertexCount(b)) return false
  for (let i = 0; i < a.verts.length; i++) if (a.verts[i] !== b.verts[i]) return false
  return true
}

// ── Model-wide operations ──────────────────────────────────────────────────

async function decimate(m: PolyMesh, target: number): Promise<PolyMesh> {
  const { MeshoptSimplifier } = await import('meshoptimizer')
  await MeshoptSimplifier.ready
  const { corners } = triangulate(m)
  const idx = new Uint32Array(corners.length)
  for (let i = 0; i < corners.length; i++) idx[i] = m.verts[corners[i]]
  // Triangles to keep: about two per quad asked for.
  const want = Math.max(12, Math.floor(target * 2)) * 3
  const out = MeshoptSimplifier.simplify(idx, m.pos, 3, Math.min(idx.length, want), 0.05, ['LockBorder'])[0]
  const faces: number[][] = []
  for (let i = 0; i < out.length; i += 3) faces.push([out[i], out[i + 1], out[i + 2]])
  const used = polyFromFaces(m.pos, faces, { smooth: m.smooth })
  return trisToQuads(compactVerts(used))
}

function compactVerts(m: PolyMesh): PolyMesh {
  const map = new Int32Array(vertexCount(m)).fill(-1)
  const pos: number[] = []
  const verts = new Uint32Array(m.verts.length)
  for (let i = 0; i < m.verts.length; i++) {
    const v = m.verts[i]
    if (map[v] < 0) {
      map[v] = pos.length / 3
      pos.push(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2])
    }
    verts[i] = map[v]
  }
  return { pos: Float32Array.from(pos), counts: m.counts.slice(), verts, ...(m.smooth !== undefined ? { smooth: m.smooth } : {}) }
}

/** Multires detail: the sculpted surface less the smoothed cage, per fine vertex. */
function detailOf(fine: PolyMesh, cage: PolyMesh, levels: number): Float32Array | null {
  const base = catmullClark(cage, levels)
  if (!sameTopology(base, fine)) return null
  const d = new Float32Array(fine.pos.length)
  for (let i = 0; i < d.length; i++) d[i] = fine.pos[i] - base.pos[i]
  return d
}

// ── Running edits on an object ─────────────────────────────────────────────

/** The selection left by the last edit of each object, while its faces stay the same. */
const selections = new Map<string, { mesh: string; sel: EditSelection }>()

/** What a selection's vertex and face numbers belong to: the model (or cage), or the shape it starts from. */
export function selectionKeyOf(o: ObjectData): string {
  return o.multires?.cage ?? (o.shape === 'mesh' && o.mesh ? o.mesh : `shape:${o.shape}:${o.round ?? 0}:${o.modifiers?.length ?? 0}`)
}

export function editSelection(o: ObjectData): EditSelection {
  const s = selections.get(o.id)
  return s && s.mesh === selectionKeyOf(o) ? s.sel : emptySelection()
}

export function setEditSelection(o: ObjectData, sel: EditSelection): void {
  selections.set(o.id, { mesh: selectionKeyOf(o), sel })
}

export interface EditResult {
  object: string
  faces: number
  vertices: number
  quads: number
  triangles: number
  selected: { faces: number; vertices: number }
  multires?: { levels: number; cage_faces: number }
  notes: string[]
  dropped: string[]
}

function isModelOp(o: MeshOp): o is ModelOp {
  return ['remesh', 'retopo', 'decimate', 'multires', 'apply_multires'].includes(o.op)
}

/** Runs edits on an object as one undo step. Selection carries over between calls. */
export async function editObject(scene: SceneLayer, id: string, ops: MeshOp[], label = 'Edit mesh'): Promise<EditResult> {
  const o = scene.getObject(id) ?? bad(`There is no object "${id}".`)
  if (o.locked) bad(`"${o.name}" is locked.`)
  if (!ops.length) bad('Give at least one edit.')
  const start = objectPoly(scene, o)
  let mesh = start.mesh
  let cage = start.cage
  let levels = o.multires?.levels ?? 0
  // With multires, edits go to the cage and the sculpted detail follows.
  let detail = cage && levels ? detailOf(mesh, cage, levels) : null
  let editing = cage ?? mesh
  let sel = editSelection(o)
  const notes: string[] = []
  let topology = false
  let run: EditOp[] = []
  const flush = (): void => {
    if (!run.length) return
    const before = editing
    const s = runEdits(editing, run, sel)
    editing = s.mesh
    sel = s.sel
    notes.push(...s.notes)
    if (!sameTopology(before, editing)) topology = true
    run = []
  }
  const settle = (): void => {
    // Rebuild the fine surface from an edited cage.
    if (!cage) {
      mesh = editing
      return
    }
    const base = catmullClark(editing, levels)
    if (detail && detail.length === base.pos.length) for (let i = 0; i < detail.length; i++) base.pos[i] += detail[i]
    else if (detail) {
      notes.push('The cage\'s faces changed, so the sculpted detail on top was lost.')
      detail = null
    }
    cage = editing
    mesh = base
  }
  for (const [i, op] of ops.entries()) {
    if (!isModelOp(op)) {
      run.push(op)
      continue
    }
    flush()
    settle()
    try {
      switch (op.op) {
        case 'remesh':
        case 'retopo': {
          if (cage) bad('Apply or remove multires first (multires levels 0, or apply_multires).')
          const faces = op.faces ?? (op.op === 'retopo' ? 2000 : undefined)
          const voxel = op.op === 'remesh' && op.voxel ? op.voxel : voxelForFaces(mesh, faces ?? 20000)
          const r = voxelRemesh(mesh, voxel, { relax: op.op === 'retopo' ? 8 : 3, smooth: mesh.smooth ?? 180 })
          notes.push(`${op.op === 'retopo' ? 'Retopologised' : 'Remeshed'} at ${Math.round(r.voxel * 100) / 100} px: ${faceCount(r.mesh)} quads.`)
          mesh = editing = r.mesh
          topology = true
          sel = emptySelection()
          break
        }
        case 'decimate': {
          if (cage) bad('Apply or remove multires first.')
          const target = op.faces ?? Math.max(8, Math.round(faceCount(mesh) * Math.min(1, Math.max(0.01, op.ratio ?? 0.5))))
          mesh = editing = await decimate(mesh, target)
          notes.push(`Decimated to ${faceCount(mesh)} faces.`)
          topology = true
          sel = emptySelection()
          break
        }
        case 'multires': {
          const L = Math.round(op.levels)
          if (!(L >= 0 && L <= 5)) bad('levels runs from 0 to 5.')
          if (!cage) {
            if (L === 0) break
            if (faceCount(mesh) * 4 ** L > 2_000_000) bad(`${faceCount(mesh)} faces at ${L} levels is too many; remesh or retopo to fewer faces first.`)
            cage = mesh
            mesh = catmullClark(cage, L)
            detail = null
          } else if (L > levels) {
            if (faceCount(mesh) * 4 ** (L - levels) > 2_000_000) bad('That many levels would make too many faces.')
            // Subdividing the sculpted surface keeps its detail.
            mesh = catmullClark(mesh, L - levels)
          } else if (L < levels) {
            // A coarser level's vertices are the first ones of a finer level.
            const coarse = catmullClark(cage, L)
            coarse.pos.set(mesh.pos.subarray(0, coarse.pos.length))
            mesh = coarse
          }
          if (L === 0) {
            cage = null
            notes.push('Multires removed; the sculpt is kept at the base level.')
          }
          levels = L
          editing = cage ?? mesh
          detail = cage ? detailOf(mesh, cage, levels) : null
          topology = true
          sel = emptySelection()
          break
        }
        case 'apply_multires':
          if (!cage) bad('This object has no multires.')
          cage = null
          levels = 0
          detail = null
          editing = mesh
          topology = true
          sel = emptySelection()
          break
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new EditError(`Step ${i + 1} (${op.op}): ${msg}`)
    }
  }
  flush()
  settle()
  const before = scene.snapshot()
  const { patch, dropped } = polyPatch(o, mesh, cage, { topology }, levels)
  scene.updateObject(id, patch)
  commitSceneEdit(scene, label, before)
  setEditSelection(scene.getObject(id)!, sel)
  return {
    object: id,
    faces: faceCount(mesh),
    vertices: vertexCount(mesh),
    quads: mesh.counts.reduce((n, c) => n + (c === 4 ? 1 : 0), 0),
    triangles: mesh.counts.reduce((n, c) => n + (c === 3 ? 1 : 0), 0),
    selected: { faces: sel.faces.size, vertices: sel.verts.size },
    ...(cage ? { multires: { levels, cage_faces: faceCount(cage) } } : {}),
    notes,
    dropped
  }
}

// ── Sculpting ──────────────────────────────────────────────────────────────

/** The object's true space to world, and back. */
export function objectFrame(scene: SceneLayer, id: string): { toWorld: Matrix4; toLocal: Matrix4 } {
  const toWorld = scene.trueToWorld(id) ?? bad(`"${id}" isn't built yet.`)
  return { toWorld, toLocal: toWorld.clone().invert() }
}

/** The ray under a canvas point, in the object's true space. */
export function localRay(scene: SceneLayer, toLocal: Matrix4, x: number, y: number, pressure = 1): SculptRay {
  const r = scene.docRay(x, y)
  const a = r.origin.clone().applyMatrix4(toLocal)
  const b = r.origin.clone().add(r.direction).applyMatrix4(toLocal)
  return { origin: a, direction: b.sub(a).normalize(), pressure }
}

export interface SculptStroke {
  /** Canvas points, [x, y] or [x, y, pressure]. */
  points: (number[] | { x: number; y: number; pressure?: number })[]
}

export interface SculptRequest {
  /** Sculpt into this shape key (made if new) instead of changing the model. */
  shapeKey?: string
  brush: SculptBrush
  strokes: SculptStroke[]
  radius?: number
  strength?: number
  invert?: boolean
  symmetry?: SculptAxis | 'none' | null
  /** Dynamic topology: edge length in pixels to keep under the brush. */
  detail?: number
  frontOnly?: boolean
}

export interface SculptResult {
  object: string
  strokes: number
  missed: number
  vertices: number
  faces: number
  dynamic_topology: boolean
  dropped: string[]
  shape_key?: { id: string; name: string }
}

export function brushSettings(req: Omit<SculptRequest, 'strokes'>, scale: number): BrushSettings {
  if (!SCULPT_BRUSHES.some((b) => b.id === req.brush)) bad(`Unknown brush "${req.brush}". Brushes: ${SCULPT_BRUSHES.map((b) => b.id).join(', ')}.`)
  const sym = req.symmetry === 'none' ? null : req.symmetry
  if (sym && !['x', 'y', 'z'].includes(sym)) bad('symmetry is x, y, z or none.')
  return {
    brush: req.brush,
    radius: Math.max(1, req.radius ?? scale * 0.15),
    strength: Math.max(0, Math.min(1, req.strength ?? 0.5)),
    invert: !!req.invert,
    symmetry: sym ?? null,
    frontOnly: req.frontOnly ?? false,
    ...(req.detail ? { detail: Math.max(0.5, req.detail) } : {})
  }
}

/** Starts sculpting an object: the sculptor in true space, and how to save its work. */
export function startSculpt(scene: SceneLayer, id: string, shapeKey?: string | null): { sculptor: Sculptor; o: ObjectData; cage: PolyMesh | null } {
  const o = scene.getObject(id) ?? bad(`There is no object "${id}".`)
  if (o.locked) bad(`"${o.name}" is locked.`)
  if (shapeKey) return { sculptor: new Sculptor(keyPoly(scene, o, shapeKey)), o, cage: null }
  const { mesh, cage } = objectPoly(scene, o)
  delete mesh.nrm
  return { sculptor: new Sculptor(mesh), o, cage }
}

/** Puts a sculpt back on its object as one undo step. */
export function commitSculpt(scene: SceneLayer, id: string, sculptor: Sculptor, cage: PolyMesh | null, label = 'Sculpt'): { dropped: string[] } {
  const o = scene.getObject(id) ?? bad(`There is no object "${id}".`)
  const mesh = sculptor.result()
  const before = scene.snapshot()
  const keepCage = cage && !sculptor.topologyChanged ? cage : null
  const { patch, dropped } = polyPatch(o, mesh, keepCage, { topology: sculptor.topologyChanged }, keepCage ? o.multires?.levels : undefined)
  if (cage && !keepCage) dropped.push('multires (dynamic topology rebuilt the faces)')
  scene.updateObject(id, patch)
  commitSceneEdit(scene, label, before)
  return { dropped }
}

/** The unit box a model's basis is stored in, from its unsculpted faces. */
function basisFrame(orig: PolyMesh): { c: Vector3; dims: Vector3 } {
  const { min, max } = polyBounds(orig)
  return { c: min.clone().add(max).multiplyScalar(0.5), dims: max.clone().sub(min).max(new Vector3(0.5, 0.5, 0.5)) }
}

/**
 * A model's faces in the shape of one of its keys (or the basis when the key
 * is new), in the object's pixels: where a shape-key sculpt starts.
 */
export function keyPoly(scene: SceneLayer, o: ObjectData, name: string): PolyMesh {
  const { mesh: orig } = objectPoly(scene, o)
  const key = o.shapeKeys?.find((k) => k.name.toLowerCase() === name.trim().toLowerCase())
  const asset = key ? getMesh(key.mesh) : undefined
  if (!asset) return orig
  const ro = renderArrays(orig)
  if (ro.positions.length !== asset.positions.length) return orig
  const { c, dims } = basisFrame(orig)
  const out = clonePoly(orig)
  for (let i = 0; i < ro.source.length; i++) {
    const v = ro.source[i]
    out.pos[v * 3] = asset.positions[i * 3] * dims.x + c.x
    out.pos[v * 3 + 1] = asset.positions[i * 3 + 1] * dims.y + c.y
    out.pos[v * 3 + 2] = asset.positions[i * 3 + 2] * dims.z + c.z
  }
  return out
}

/**
 * The sculpt becomes the shape of a key (made if new) and the model keeps
 * its own shape, as one undo step. `show` turns the key up to full when it is
 * at rest, so a sculpt in the app stays in view.
 */
export function commitShapeKey(scene: SceneLayer, id: string, sculptor: Sculptor, name: string, show = false): { id: string; name: string } {
  const o = scene.getObject(id) ?? bad(`There is no object "${id}".`)
  if (sculptor.topologyChanged) bad('A shape key keeps the model\'s points: sculpt it without detail (dynamic topology).')
  if (o.multires) bad('Apply multires first: shape keys go on the model itself.')
  const before = scene.snapshot()
  const { mesh: orig } = objectPoly(scene, o)
  const { c, dims } = basisFrame(orig)
  if (o.shape !== 'mesh' || !o.mesh) {
    // A plain shape becomes a model first, so the key has a basis to mix into.
    scene.updateObject(id, polyPatch(o, orig, null, { topology: true }).patch)
  }
  const sculpted = sculptor.result()
  const basis = o.mesh ? getMesh(o.mesh) : undefined
  const ro = renderArrays(orig)
  if (!basis || ro.positions.length !== basis.positions.length || vertexCount(sculpted) !== vertexCount(orig)) {
    bad('The sculpt changed the model\'s points, so it can\'t be a shape key.')
  }
  // Each drawn point of the basis takes its face vertex's new place; its normal comes from
  // the sculpted corner nearest the basis normal, so hard edges stay hard.
  const rs = renderArrays(sculpted)
  const first = new Int32Array(vertexCount(sculpted) + 1)
  for (let i = 0; i < rs.source.length; i++) first[rs.source[i] + 1]++
  for (let v = 0; v < first.length - 1; v++) first[v + 1] += first[v]
  const fill = first.slice()
  const list = new Int32Array(rs.source.length)
  for (let i = 0; i < rs.source.length; i++) list[fill[rs.source[i]]++] = i
  const n = ro.source.length
  const positions = new Float32Array(n * 3)
  const normals = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const v = ro.source[i]
    positions[i * 3] = (sculpted.pos[v * 3] - c.x) / dims.x
    positions[i * 3 + 1] = (sculpted.pos[v * 3 + 1] - c.y) / dims.y
    positions[i * 3 + 2] = (sculpted.pos[v * 3 + 2] - c.z) / dims.z
    let best = -1, bestDot = -Infinity
    for (let k = first[v]; k < first[v + 1]; k++) {
      const j = list[k]
      const dot = rs.normals[j * 3] * ro.normals[i * 3] + rs.normals[j * 3 + 1] * ro.normals[i * 3 + 1] + rs.normals[j * 3 + 2] * ro.normals[i * 3 + 2]
      if (dot > bestDot) {
        bestDot = dot
        best = j
      }
    }
    const x = rs.normals[best * 3] * dims.x, y = rs.normals[best * 3 + 1] * dims.y, z = rs.normals[best * 3 + 2] * dims.z
    const l = Math.hypot(x, y, z) || 1
    normals[i * 3] = x / l
    normals[i * 3 + 1] = y / l
    normals[i * 3 + 2] = z / l
  }
  const mesh = addMesh({ positions, normals, indices: basis!.indices })
  const keys = (o.shapeKeys ?? []).map((k) => ({ ...k }))
  const label = name.trim().slice(0, 60) || `Key ${keys.length + 1}`
  let key = keys.find((k) => k.name.toLowerCase() === label.toLowerCase())
  if (key) {
    key.mesh = mesh
    if (show && Math.abs(key.value) < 1e-6) key.value = 1
  } else {
    key = { id: newId('sk'), name: label, mesh, value: show ? 1 : 0 }
    keys.push(key)
  }
  scene.updateObject(id, { shapeKeys: keys })
  commitSceneEdit(scene, `Sculpt shape key ${label}`, before)
  return { id: key.id, name: key.name }
}

/** Sculpts strokes given as canvas points, as one undo step. */
export function sculptObject(scene: SceneLayer, id: string, req: SculptRequest): SculptResult {
  if (!req.strokes?.length) bad('Give at least one stroke.')
  if (req.shapeKey && req.detail) bad('A shape key keeps the model\'s points: leave out detail.')
  const { sculptor, o, cage } = startSculpt(scene, id, req.shapeKey)
  if (cage && req.detail) bad('Dynamic topology and multires don\'t mix: apply multires first.')
  const s = brushSettings(req, Math.max(o.size.w, o.size.h, o.size.d))
  const { toLocal } = objectFrame(scene, id)
  let missed = 0
  for (const [k, st] of req.strokes.entries()) {
    if (!Array.isArray(st.points) || !st.points.length) bad(`strokes[${k}] has no points.`)
    const rays = st.points.map((p, j) => {
      const [x, y, pr] = Array.isArray(p) ? p : [p.x, p.y, p.pressure]
      if (!Number.isFinite(x) || !Number.isFinite(y)) bad(`strokes[${k}].points[${j}] isn't a point.`)
      return localRay(scene, toLocal, x, y, pr ?? 1)
    })
    if (!sculptor.strokeAlong(s, rays)) missed++
  }
  if (missed === req.strokes.length) bad(`No stroke started on "${o.name}": the first point of a stroke has to be on the model.`)
  if (req.shapeKey) {
    const key = commitShapeKey(scene, id, sculptor, req.shapeKey)
    const st = sculptor.stats()
    return { object: id, strokes: req.strokes.length - missed, missed, vertices: st.vertices, faces: st.triangles, dynamic_topology: false, dropped: [], shape_key: key }
  }
  const { dropped } = commitSculpt(scene, id, sculptor, cage, `Sculpt (${s.brush.replace('_', ' ')})`)
  const st = sculptor.stats()
  return { object: id, strokes: req.strokes.length - missed, missed, vertices: st.vertices, faces: st.triangles, dynamic_topology: sculptor.topologyChanged, dropped }
}

// ── Picking for edit mode ──────────────────────────────────────────────────

/** Finds faces and vertices of a polygon mesh under the pointer. */
export class PolyPicker {
  private bvh
  private triFace: Uint32Array
  constructor(readonly mesh: PolyMesh) {
    // The tree's triangles come in the same order as triangulate's.
    this.bvh = meshBvh(mesh)
    this.triFace = triangulate(mesh).face
  }

  /** Whether nothing of the model is in front of a point on it, along a ray through that point. */
  sees(ray: SculptRay, p: Vector3): boolean {
    const far = p.clone().sub(ray.origin).dot(ray.direction), hit = this.bvh.raycastFirst(new Ray(ray.origin, ray.direction), 2)
    return !hit || hit.distance >= far - Math.max(1e-3, Math.abs(far) * 1e-4)
  }

  /** The face the ray hits first, the hit point, and the nearest corner of that face. */
  pick(ray: SculptRay): { face: number; point: Vector3; vertex: number } | null {
    const hit = this.bvh.raycastFirst(new Ray(ray.origin, ray.direction), 2)
    if (!hit || hit.faceIndex == null) return null
    const face = this.triFace[hit.faceIndex]
    let start = 0
    for (let f = 0; f < face; f++) start += this.mesh.counts[f]
    let vertex = -1, best = Infinity
    for (let k = 0; k < this.mesh.counts[face]; k++) {
      const v = this.mesh.verts[start + k]
      const d = hit.point.distanceToSquared(new Vector3(this.mesh.pos[v * 3], this.mesh.pos[v * 3 + 1], this.mesh.pos[v * 3 + 2]))
      if (d < best) {
        best = d
        vertex = v
      }
    }
    return { face, point: hit.point.clone(), vertex }
  }
}
