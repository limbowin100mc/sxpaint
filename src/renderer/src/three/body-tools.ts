// Body and panel tools on scene objects: surfaces through curves (loft.ts),
// doors and hoods cut out of a body (panel-cut.ts) on a hinge, and the bump
// check (surface-check.ts).
//
// Everything is given as the object's own x, y, z are: canvas pixels, y down,
// z toward the viewer, as if the object weren't turned. A body made from curves
// keeps them, and the openings cut in it, so both can be changed later.

import { CatmullRomCurve3, Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { editor } from '../engine/editor'
import { newId } from '../engine/geom'
import { loftMesh, loftSkin, mapSurface, sampleKnots, splineRows } from './loft'
import { objectPoly, polyPatch } from './mesh-edit'
import { hasModifiers } from './modifiers'
import { ensureScene, primaryHex } from './objects'
import { cutPanel, moveShell, PART, pickFaces, type PanelCut, type PanelResult, type Shell } from './panel-cut'
import { polyBounds, renderArrays, vertexCount, type PolyMesh } from './poly'
import type { SceneLayer } from './scene-layer'
import { activeScene, allScenes, commitSceneEdit, sceneEdit, selectedObjectId, threeState } from './state'
import { checkSurface, type SurfaceReport } from './surface-check'
import type { Finish, LoftCut, LoftData, ObjectData, SurfaceCurve, SurfacePoint, Vec3 } from './types'

const DEG = Math.PI / 180
type AxisName = 'x' | 'y' | 'z'
const AXES: AxisName[] = ['x', 'y', 'z']

/** Three.js axes from doc ones, and back: only y turns over. */
const up = (p: { x?: number; y?: number; z?: number }): Vector3 => new Vector3(p.x ?? 0, -(p.y ?? 0), p.z ?? 0)
const down = (v: Vector3): Vec3 => ({ x: v.x, y: v.y === 0 ? 0 : -v.y, z: v.z })
const minus = (a: Vec3): Vec3 => ({ x: -a.x, y: -a.y, z: -a.z })

// ── Surfaces ───────────────────────────────────────────────────────────────

export interface SurfaceSpec extends Partial<Omit<LoftData, 'mirror' | 'mirrorAt' | 'built' | 'cuts'>> {
  mirror?: AxisName | { axis: AxisName; at?: number } | null
  /** Moves single points of the curves it has. */
  setPoints?: { curve: number; point: number; guide?: boolean; x?: number; y?: number; z?: number; sharp?: boolean; round?: number }[]
}

function cleanCurves(list: unknown, what: string): SurfaceCurve[] {
  if (!Array.isArray(list)) throw new Error(`${what} must be a list of curves, each { points: [{ x, y, z }, …] }.`)
  return list.map((c: unknown, i) => {
    const points = Array.isArray(c) ? c : (c as SurfaceCurve | null)?.points
    if (!Array.isArray(points)) throw new Error(`${what}[${i}] needs points.`)
    const { sharp, round } = Array.isArray(c) ? ({} as SurfaceCurve) : (c as SurfaceCurve)
    return {
      points: points.map((p: SurfacePoint, k) => {
        const [x, y, z] = [p?.x, p?.y, p?.z ?? 0].map(Number)
        if (![x, y, z].every(Number.isFinite)) throw new Error(`${what}[${i}].points[${k}] needs numbers for x and y (and z).`)
        return { x, y, z, ...(p.sharp ? { sharp: true } : {}), ...(p.round && p.round > 0 ? { round: Number(p.round) } : {}) }
      }),
      ...(sharp ? { sharp: true } : {}), ...(round && round > 0 ? { round: Number(round) } : {})
    }
  })
}

/** The surface's mesh with its openings, in the space its points are in (y up). */
function buildLoft(d: LoftData): { mesh: PolyMesh; notes: string[] } {
  if (!d.cuts?.length) return loftMesh(d)
  const r = replay(d)
  return { mesh: r.last!.body, notes: r.notes }
}

/** The sheet the last cut left, so the next one needn't redo every cut before it. */
let kept: { key: string; shell: Shell } | null = null

const keyOf = (d: LoftData): string => JSON.stringify({ ...d, built: 0 })

/** The surface with the openings it has so far, ready for another. */
function openSheet(o: ObjectData, d: LoftData): { mesh: PolyMesh; shell?: Shell } {
  const b = o.loft?.built
  if (kept && b && b.w === o.size.w && b.h === o.size.h && b.d === o.size.d && kept.key === keyOf(o.loft!)) return { mesh: kept.shell.skin, shell: kept.shell }
  const r = replay(d)
  return { mesh: r.mesh, shell: r.last?.shell }
}

function replay(d: LoftData): { mesh: PolyMesh; last: PanelResult | null; notes: string[] } {
  const { mesh, notes } = loftSkin(d)
  let last: PanelResult | null = null
  for (const c of d.cuts ?? []) last = cutPanel(last?.body ?? mesh, cutOf(c, d), last?.shell)
  return { mesh: last?.body ?? mesh, last, notes }
}

const cutOf = (c: LoftCut, d: LoftData): PanelCut => ({
  outline: c.outline.map(up), dir: up(c.dir), gap: c.gap, edge: c.edge, cell: c.cell, lip: c.lip, thickness: 1, ...(d.thickness && d.thickness > 0 ? { body: d.thickness } : {})
})

/** polyPatch, with a moved pivot left where it is. */
function fit(o: ObjectData, mesh: PolyMesh, loft?: LoftData): { patch: Partial<ObjectData>; dropped: string[] } {
  const r = polyPatch(o, mesh, null, { topology: true })
  const b = polyBounds(mesh)
  const centre = down(b.min.clone().add(b.max).multiplyScalar(0.5))
  if (o.pivot) {
    r.patch.position = { x: o.position.x + centre.x, y: o.position.y + centre.y, z: o.position.z + centre.z }
    r.patch.pivot = { x: o.pivot.x - centre.x, y: o.pivot.y - centre.y, z: o.pivot.z - centre.z }
  }
  if (loft) r.patch.loft = { ...mapSurface(loft, { x: 1, y: 1, z: 1 }, minus(centre)), built: { ...(r.patch.size ?? o.size) } }
  return r
}

/** The curves an object was made from, at the size it is now, around its centre. */
function loftNow(o: ObjectData): LoftData | null {
  if (!o.loft) return null
  const b = o.loft.built
  if (!b) return o.loft
  return mapSurface(o.loft, { x: o.size.w / b.w, y: o.size.h / b.h, z: o.size.d / b.d }, { x: 0, y: 0, z: 0 })
}

/** An object's curves in canvas pixels, for reading back. */
export function loftOut(o: ObjectData): LoftData | null {
  const d = loftNow(o)
  if (!d) return null
  const { built: _built, cuts: _cuts, ...rest } = mapSurface(d, { x: 1, y: 1, z: 1 }, o.position)
  const r = (n: number): number => Math.round(n * 100) / 100
  const tidy = (c: SurfaceCurve): SurfaceCurve => ({ ...c, points: c.points.map((p) => ({ ...p, x: r(p.x), y: r(p.y), z: r(p.z ?? 0) })) })
  return { ...rest, curves: rest.curves.map(tidy), ...(rest.guides ? { guides: rest.guides.map(tidy) } : {}) }
}

function applySpec(base: LoftData, spec: SurfaceSpec, middle: Vec3): LoftData {
  const d: LoftData = { ...base }
  if (spec.curves !== undefined) d.curves = cleanCurves(spec.curves, 'curves')
  if (spec.guides !== undefined) {
    if (spec.guides?.length) d.guides = cleanCurves(spec.guides, 'guides')
    else delete d.guides
  }
  for (const k of ['closed', 'loop', 'straight', 'caps', 'flip'] as const) if (spec[k] !== undefined) d[k] = spec[k] === true
  for (const k of ['thickness', 'detail'] as const) if (spec[k] !== undefined) {
    if (!Number.isFinite(spec[k])) throw new Error(`${k} must be a number.`)
    d[k] = spec[k]
  }
  if (spec.mirror === null) {
    delete d.mirror
    delete d.mirrorAt
  } else if (spec.mirror !== undefined) {
    const m = typeof spec.mirror === 'string' ? { axis: spec.mirror } : spec.mirror
    if (!AXES.includes(m.axis)) throw new Error('mirror is x, y or z.')
    d.mirror = m.axis
    d.mirrorAt = 'at' in m && m.at !== undefined ? Number(m.at) : middle[m.axis]
  }
  if (spec.setPoints?.length) {
    d.curves = d.curves.map((c) => ({ ...c, points: c.points.map((p) => ({ ...p })) }))
    d.guides = d.guides?.map((c) => ({ ...c, points: c.points.map((p) => ({ ...p })) }))
    spec.setPoints.forEach((s, i) => {
      const p = (s.guide ? d.guides : d.curves)?.[s.curve]?.points[s.point]
      if (!p) throw new Error(`set_points[${i}]: there is no point ${s.point} on ${s.guide ? 'guide' : 'curve'} ${s.curve} (both count from 0).`)
      for (const k of AXES) if (s[k] !== undefined) p[k] = Number(s[k])
      if (s.sharp !== undefined) p.sharp = s.sharp
      if (s.round !== undefined) p.round = s.round
    })
  }
  return d
}

const middleOf = (d: LoftData): Vec3 => {
  const all = d.curves.flatMap((c) => c.points)
  const mid = (k: AxisName): number => {
    let lo = Infinity, hi = -Infinity
    for (const p of all) {
      lo = Math.min(lo, p[k] ?? 0)
      hi = Math.max(hi, p[k] ?? 0)
    }
    return (lo + hi) / 2
  }
  return { x: mid('x'), y: mid('y'), z: mid('z') }
}

/** A new object from curves in canvas pixels. `canvas` is its middle, where a mirror stands unless told. */
export function newSurface(spec: SurfaceSpec, look: { name: string; color: string; finish: Finish }, canvas: Vec3): { obj: ObjectData; notes: string[] } {
  if (!spec.curves) throw new Error('curves is required: at least 2, each { points: [{ x, y, z }, …] } in canvas pixels.')
  const d = applySpec({ curves: [] }, spec, canvas)
  if (!d.curves.length) throw new Error('A surface needs at least 2 curves.')
  const at = middleOf(d)
  const local = mapSurface(d, { x: 1, y: 1, z: 1 }, minus(at))
  const { mesh, notes } = buildLoft(local)
  const obj: ObjectData = { id: newId('obj'), shape: 'mesh', position: at, rotation: { x: 0, y: 0, z: 0 }, size: { w: 0, h: 0, d: 0 }, ...look }
  return { obj: strip({ ...obj, ...fit(obj, mesh, local).patch }), notes }
}

/** The patch that gives a surface object new curves or settings. */
export function reshapeSurface(o: ObjectData, spec: SurfaceSpec, canvas: Vec3): { patch: Partial<ObjectData>; notes: string[] } {
  const now = loftNow(o)
  if (!now) throw new Error(`"${o.name}" wasn't made from curves (or its mesh was edited since), so it can't be reshaped with surface_3d. Use edit_mesh, or make a new surface.`)
  const d = mapSurface(applySpec(mapSurface(now, { x: 1, y: 1, z: 1 }, o.position), spec, canvas), { x: 1, y: 1, z: 1 }, minus(o.position))
  const { mesh, notes } = buildLoft(d)
  const { patch, dropped } = fit(o, mesh, d)
  // Its modifiers work on whatever shape it has.
  delete patch.modifiers
  if (d.cuts?.length) notes.push('Its openings were cut again in the new shape. The panels keep their old one: delete and cut them again if the surface moved there.')
  return { patch, notes: [...notes, ...dropped.map((x) => `Lost ${x}.`)] }
}

function strip<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k]
  return o
}

// ── Panels ─────────────────────────────────────────────────────────────────

const SIDES = {
  front: [0, 0, 1], back: [0, 0, -1], left: [-1, 0, 0], right: [1, 0, 0], top: [0, 1, 0], bottom: [0, -1, 0]
} as const
export type SideName = keyof typeof SIDES

export interface PanelSpec {
  /** The closed line round the panel. Corners unless `smooth`. */
  outline?: { x?: number; y?: number; z?: number; smooth?: boolean; round?: number }[]
  /** Or a drawn shape object to use as the line. */
  outlineObject?: string
  /** The side it is seen from, or the direction toward the eye. */
  from?: SideName | Vec3
  name?: string
  gap?: number
  /** Rounding of the outline's corners. */
  corner?: number
  /** Rounding of the panel's and the opening's edges. */
  edge?: number
  thickness?: number
  lip?: number
  bay?: number
  bayColor?: string
  innerColor?: string
  innerFinish?: Finish
  cell?: number
  hinge?: SideName | { side?: SideName; from?: Partial<Vec3>; to?: Partial<Vec3>; open?: number }
  /** Degrees it stands open now. */
  opened?: number
  mirror?: AxisName
}

export interface PanelOut {
  panel: string
  inner?: string
  bay?: string
  hinge?: { group: string; property: `rotation_${AxisName}`; open: number }
}

const sideVector = (s: SideName | Vec3, what: string): Vector3 => {
  const v = typeof s === 'string' ? (SIDES[s] ? new Vector3(...SIDES[s]) : null) : up(s)
  if (!v || !(v.length() > 1e-6)) throw new Error(`${what} is front, back, left, right, top or bottom${what === 'from' ? ', or a direction { x, y, z } toward the eye' : ''}.`)
  return v.normalize()
}

/** The outline as a fine closed line, smooth points curved and corners rounded. Local, y up. */
function outlinePath(pts: { p: Vector3; smooth?: boolean; round?: number }[], dir: Vector3, step: number): Vector3[] {
  const flat = pts.map((q) => q.p.clone().addScaledVector(dir, -q.p.dot(dir)))
  const keep = pts.map((_, i) => i).filter((i) => flat[i].distanceTo(flat[(i + 1) % flat.length]) > 1e-3)
  if (keep.length < 3) throw new Error('The outline needs at least 3 different points, seen from the side it cuts from.')
  const knots = [0]
  keep.forEach((i, k) => knots.push(knots[k] + flat[i].distanceTo(flat[keep[(k + 1) % keep.length]])))
  const at = keep.map((i) => ({ sharp: !pts[i].smooth, round: pts[i].round ?? 0 }))
  const { xs } = sampleKnots(knots, true, at, step, at.map((a, i) => a.sharp && at[(i + 1) % at.length].sharp))
  return splineRows(knots, true, at, xs).map((row) => {
    const v = new Vector3()
    keep.forEach((i, k) => v.addScaledVector(flat[i], row[k]))
    return v
  })
}

const LOOK = ['color', 'finish', 'gradient', 'material', 'surface', 'pattern', 'opacity', 'glow', 'parent'] as const

export function cutPanels(scene: SceneLayer, id: string, spec: PanelSpec): { body: string; panels: PanelOut[]; notes: string[] } {
  const o = scene.getObject(id)
  if (!o) throw new Error(`There is no 3D object with id "${id}".`)
  if (o.locked) throw new Error(`"${o.name}" is locked.`)
  if (o.skin) throw new Error(`"${o.name}" is bound to a rig: cut its panels before binding it.`)
  const notes: string[] = []
  const from = spec.from ?? 'front'
  const dir = sideVector(from, 'from')
  const loft = !hasModifiers(o) && !o.deform ? loftNow(o) : null
  const start: { mesh: PolyMesh; shell?: Shell } = loft ? openSheet(o, loft) : { mesh: objectPoly(scene, o).mesh }
  const box = polyBounds(start.mesh)
  const diag = box.max.distanceTo(box.min)
  const num = (v: number | undefined, or: number, least: number, what: string): number => {
    if (v === undefined) return or
    if (!Number.isFinite(v) || v < least) throw new Error(`${what} must be a number of pixels, ${least} or more.`)
    return v
  }
  const gap = num(spec.gap, Math.max(0.6, diag * 0.003), 0.05, 'gap')
  const edge = num(spec.edge, gap * 0.4, 0, 'edge')
  const corner = num(spec.corner, 0, 0, 'corner')
  const thickness = num(spec.thickness, loft?.thickness && loft.thickness > 0 ? loft.thickness : Math.max(1, diag * 0.008), 0.05, 'thickness')
  const lip = num(spec.lip, Math.max(thickness * 1.5, gap * 3), 0, 'lip')

  // The outline, around the body's centre.
  let pts: { p: Vector3; smooth?: boolean; round?: number }[]
  if (spec.outlineObject) {
    const shape = scene.getObject(spec.outlineObject)
    const to = scene.trueToWorld(id), of = shape && scene.trueToWorld(shape.id)
    if (!shape || !to || !of) throw new Error(`There is no 3D object with id "${spec.outlineObject}" on the body's layer.`)
    if (!shape.points?.length) throw new Error(`"${shape.name}" has no outline: use a doodle, or a closed curve from add_curve.`)
    const m = to.invert().multiply(of)
    pts = shape.points.map((q) => ({ p: up(q).applyMatrix4(m), round: corner }))
  } else {
    if (!Array.isArray(spec.outline) || spec.outline.length < 3) throw new Error('outline is required: at least 3 points { x, y, z } round the panel, in canvas pixels (or outline_object).')
    pts = spec.outline.map((q, i) => {
      const at = { x: q?.x ?? o.position.x, y: q?.y ?? o.position.y, z: q?.z ?? o.position.z }
      if (![at.x, at.y, at.z].every((n) => typeof n === 'number' && Number.isFinite(n))) throw new Error(`outline[${i}] needs numbers.`)
      return { p: up({ x: at.x - o.position.x, y: at.y - o.position.y, z: at.z - o.position.z }), smooth: q.smooth, round: q.round ?? corner }
    })
  }
  const rough = pts.reduce((s, q, i) => {
    const e = pts[(i + 1) % pts.length].p.clone().sub(q.p)
    return s + e.addScaledVector(dir, -e.dot(dir)).length()
  }, 0)
  const cell = num(spec.cell, Math.max(gap * 1.5, rough / 260), 0.2, 'cell')
  const path = outlinePath(pts, dir, cell / 2)

  const sheet = loft?.thickness && loft.thickness > 0 ? { body: loft.thickness } : {}
  const base: PanelCut = { outline: path, dir, gap, edge, thickness, lip, cell, ...sheet, ...(spec.bay ? { bay: num(spec.bay, 0, 0.1, 'bay') } : {}) }
  const jobs: { cut: PanelCut; flip: AxisName | null }[] = [{ cut: base, flip: null }]
  if (spec.mirror) {
    const a = spec.mirror
    if (!AXES.includes(a)) throw new Error('mirror is x, y or z.')
    const plane = loft?.mirror === a ? up({ [a]: loft.mirrorAt ?? 0 })[a] : 0
    const turn = (v: Vector3, at: number): Vector3 => {
      const c = v.clone()
      c[a] = 2 * at - c[a]
      return c
    }
    jobs.push({ cut: { ...base, outline: path.map((p) => turn(p, plane)), dir: turn(dir, 0) }, flip: a })
  }

  const cuts: LoftCut[] = [...(loft?.cuts ?? [])]
  let shell = start.shell
  let mesh = start.mesh
  const made = jobs.map(({ cut, flip }) => {
    const r = cutPanel(mesh, cut, shell)
    cuts.push({ outline: cut.outline.map(down), dir: down(cut.dir), gap, edge, cell, lip })
    shell = r.shell
    mesh = r.body
    notes.push(...r.notes)
    return { r, flip }
  })

  // Where the body's own space is in its group, before anything moves.
  const toParent = scene.parentMatrix(id).invert().multiply(scene.trueToWorld(id) ?? new Matrix4())
  const before = scene.snapshot()
  const panels: PanelOut[] = []
  try {
    const { patch, dropped } = fit(o, mesh, loft ? { ...loft, cuts } : undefined)
    scene.updateObject(id, patch)
    if (shell && patch.loft) {
      const b = polyBounds(mesh)
      kept = { key: keyOf(patch.loft), shell: moveShell(shell, b.min.clone().add(b.max).multiplyScalar(-0.5)) }
    }
    notes.push(...dropped.map((x) => `The body lost ${x}.`))
    if (spec.outlineObject) scene.updateObject(spec.outlineObject, { visible: false })
    const add = (m: PolyMesh, name: string, look: Partial<ObjectData>): string => {
      const like: ObjectData = { id: newId('obj'), name, shape: 'mesh', position: { ...o.position }, rotation: { ...o.rotation }, size: { ...o.size }, color: o.color, finish: o.finish }
      for (const k of LOOK) if (o[k] !== undefined) (like as unknown as Record<string, unknown>)[k] = structuredClone(o[k])
      if (o.pivot) like.pivot = { ...o.pivot }
      Object.assign(like, look)
      scene.addObject(strip({ ...like, ...fit(like, m).patch }))
      return like.id
    }
    made.forEach(({ r, flip }) => {
      const name = `${spec.name?.trim() || 'Panel'}${flip ? ' (other side)' : ''}`
      const plain = { gradient: undefined, material: undefined, surface: undefined, pattern: undefined, opacity: undefined, glow: undefined }
      const split = spec.innerColor !== undefined || spec.innerFinish !== undefined
      const out: PanelOut = { panel: add(split ? pickFaces(r.panel, (f) => r.parts[f] !== PART.inner) : r.panel, name, {}) }
      if (split) out.inner = add(pickFaces(r.panel, (f) => r.parts[f] === PART.inner), `${name} inside`, { ...plain, color: spec.innerColor ?? o.color, finish: spec.innerFinish ?? 'matte' })
      if (r.bay) out.bay = add(r.bay, `${name} opening`, { ...plain, color: spec.bayColor ?? '#1c1c1e', finish: 'matte' })
      if (spec.hinge) out.hinge = hang(scene, spec, [out.panel, ...(out.inner ? [out.inner] : [])], name, r, dir, flip, o, toParent)
      panels.push(out)
    })
  } catch (err) {
    scene.load(before)
    throw err
  }
  scene.render()
  commitSceneEdit(scene, `Cut ${(spec.name?.trim() || 'panel').toLowerCase()}`, before)
  return { body: id, panels, notes }
}

/** Puts a panel in a group that turns about its hinge, and says which way opens it. */
function hang(
  scene: SceneLayer, spec: PanelSpec, ids: string[], name: string, r: PanelResult, seen: Vector3, flip: AxisName | null, o: ObjectData, toParent: Matrix4
): NonNullable<PanelOut['hinge']> {
  const h = typeof spec.hinge === 'string' ? { side: spec.hinge } : spec.hinge!
  const turned = (v: Vector3): Vector3 => {
    if (flip) v[flip] = -v[flip]
    return v
  }
  // The way the panel's outside faces: its rim's middle to its skin's, or simply where it was seen from.
  const n = turned(seen.clone())
  const rim = r.rim
  const mid = rim.reduce((s, p) => s.add(p), new Vector3()).divideScalar(rim.length)
  let at: Vector3, axis: Vector3
  if (h.from && h.to) {
    const local = (q: Partial<Vec3>): Vector3 => up({ x: (q.x ?? o.position.x) - o.position.x, y: (q.y ?? o.position.y) - o.position.y, z: (q.z ?? o.position.z) - o.position.z })
    const a = local(h.from), b = local(h.to)
    if (a.distanceTo(b) < 1e-3) throw new Error('hinge.from and hinge.to are the same point.')
    if (flip) {
      const plane = o.loft?.mirror === flip ? up({ [flip]: loftNow(o)?.mirrorAt ?? 0 })[flip] : 0
      for (const p of [a, b]) p[flip] = 2 * plane - p[flip]
    }
    at = a.clone().add(b).multiplyScalar(0.5)
    axis = b.sub(a).normalize()
  } else {
    if (!h.side) throw new Error('hinge is a side (front, back, left, right, top, bottom), or { from, to } points on its axis.')
    const side = turned(sideVector(h.side, 'hinge'))
    axis = side.clone().cross(n)
    if (axis.length() < 0.2) throw new Error(`The hinge can't be at the ${h.side}: the panel is seen from there. Pick a side of its outline.`)
    axis.normalize()
    // At the outermost point of that side, on the outer skin, so nothing swings into the body.
    const far = Math.max(...rim.map((p) => p.dot(side))), near = Math.min(...rim.map((p) => p.dot(side)))
    const by = rim.filter((p) => p.dot(side) > far - (far - near) * 0.15)
    const out = side.clone().addScaledVector(axis, -side.dot(axis)).normalize(), face = axis.clone().cross(out).normalize()
    const lift = Math.max(...by.map((p) => p.dot(n))) - mid.dot(n)
    at = mid.clone().addScaledVector(side, far - mid.dot(side))
    at.addScaledVector(face, lift * Math.sign(face.dot(n) || 1))
  }
  // Which way round lifts the far edge outward.
  const arm = mid.clone().sub(at)
  if (axis.clone().cross(arm).dot(n) < 0) axis.negate()

  const turn = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(toParent))
  const spot = scene.worldToDocPoint(at.clone().applyMatrix4(toParent))
  const way = axis.clone().applyQuaternion(turn)
  const open = Math.min(180, Math.max(1, Math.abs(h.open ?? (Math.abs(n.y) > 0.7 ? 55 : 65)))) * DEG
  let letter: AxisName = 'y', sign = 1
  const straight = AXES.find((k) => Math.abs(way[k]) > 0.9998)
  const g = scene.makeGroup(ids, name)
  let hinge = g
  if (straight) {
    letter = straight
    sign = Math.sign(way[straight])
  } else {
    // A tilted axis: an outer group leans, and the panel's own turns upright inside it.
    const parent = scene.parentOf(g.id)
    for (const id of ids) scene.setParent(id, parent)
    const e = new Euler().setFromQuaternion(new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), way), 'XYZ')
    scene.updateGroup(g.id, { name: `${name} hinge`, position: spot, pivot: spot, rotation: { x: e.x, y: e.y, z: e.z } })
    for (const id of ids) scene.setParent(id, g.id)
    hinge = scene.makeGroup(ids, name)
  }
  // The pivot of a group is in its parent's frame; the leaning group's own pivot is the same spot.
  scene.setPivot(hinge.id, spot)
  const angle = open * sign
  scene.updateGroup(hinge.id, { hinge: { axis: letter, open: angle } })
  const shown = spec.opened !== undefined ? Math.max(0, Math.min(180, spec.opened)) * DEG * sign : 0
  if (shown) scene.updateGroup(hinge.id, { rotation: { x: 0, y: 0, z: 0, [letter]: shown } })
  // Users turn z clockwise.
  return { group: hinge.id, property: `rotation_${letter}`, open: Math.round(((letter === 'z' ? -angle : angle) / DEG) * 10) / 10 }
}

/** Opens a hinged panel: 0 shut, 1 all the way. */
export function openPanel(scene: SceneLayer, group: string, amount: number): void {
  const g = scene.getGroup(group)
  if (g?.hinge) scene.updateGroup(group, { rotation: { x: 0, y: 0, z: 0, [g.hinge.axis]: g.hinge.open * Math.max(0, Math.min(1, amount)) } })
}

// ── Checking ───────────────────────────────────────────────────────────────

export interface CheckOut {
  object: string
  name: string
  measured: number
  skipped: number
  worst_degrees: number
  typical_degrees: number
  bumps: number
  places: { x: number; y: number; z: number; canvas: { x: number; y: number }; degrees: number; height: number; size: number; facing: SideName }[]
}

const reports = new Map<string, { key: string; mesh: PolyMesh; report: SurfaceReport }>()

/** The bump check of an object, kept until its shape changes. */
function reportOf(scene: SceneLayer, o: ObjectData, limit: number, most: number): { mesh: PolyMesh; report: SurfaceReport } {
  const key = JSON.stringify([o.mesh ?? o.shape, o.size, o.round, o.modifiers, o.deform, limit, most])
  const known = reports.get(o.id)
  if (known?.key === key) return known
  const { mesh } = objectPoly(scene, o)
  const made = { key, mesh, report: checkSurface(mesh, { limit, most }) }
  if (reports.size > 24) reports.clear()
  reports.set(o.id, made)
  return made
}

export function checkObject(scene: SceneLayer, id: string, limit = 0.5, most = 12): CheckOut {
  const o = scene.getObject(id)
  if (!o) throw new Error(`There is no 3D object with id "${id}".`)
  const { report } = reportOf(scene, o, limit, most)
  const world = scene.trueToWorld(id) ?? new Matrix4()
  const r2 = (n: number): number => Math.round(n * 100) / 100
  return {
    object: id, name: o.name, measured: report.measured, skipped: report.skipped, worst_degrees: r2(report.worst), typical_degrees: r2(report.typical), bumps: report.count,
    places: report.bumps.map((b) => {
      const c = scene.worldToCanvas(b.at.clone().applyMatrix4(world))
      const p = down(b.at)
      const facing = (Object.keys(SIDES) as SideName[]).reduce((best, s) => (new Vector3(...SIDES[s]).dot(b.normal) > new Vector3(...SIDES[best]).dot(b.normal) ? s : best))
      return {
        x: r2(p.x + o.position.x), y: r2(p.y + o.position.y), z: r2(p.z + o.position.z), canvas: { x: r2(c.x), y: r2(c.y) },
        degrees: r2(b.angle), height: Math.round(b.height * 1000) / 1000, size: r2(b.size), facing
      }
    })
  }
}

export type InspectKind = 'zebra' | 'curvature' | 'bumps'

const mix = (a: number[], b: number[], t: number): number[] => a.map((v, i) => v + (b[i] - v) * t)

/** A picture of the view, canvas sized, that shows how a surface runs: see InspectKind. */
export function inspectPicture(scene: SceneLayer, kind: InspectKind, id: string | null): HTMLCanvasElement | null {
  if (kind === 'zebra') return scene.renderAux('zebra', id ? { ids: [id] } : {}).canvas
  const o = id ? scene.getObject(id) : null
  const drawn = o && scene.objectMesh(o.id)?.geometry.getAttribute('position')
  if (!o || !drawn) return null
  const { mesh, report } = reportOf(scene, o, 0.5, 12)
  const nv = vertexCount(mesh), b = polyBounds(mesh), diag = b.max.distanceTo(b.min)
  const tint = (v: number): number[] => {
    const grey = [0.62, 0.62, 0.62]
    if (kind === 'bumps') {
      const t = report.tilt[v]
      if (Number.isNaN(t)) return [0.4, 0.4, 0.42]
      return t < 0.5 ? mix([0.55, 0.68, 0.58], [0.9, 0.78, 0.3], t / 0.5) : mix([0.9, 0.6, 0.2], [0.85, 0.12, 0.1], Math.min(1, (t - 0.5) / 1.5))
    }
    if (Number.isNaN(report.tilt[v])) return [0.4, 0.4, 0.42]
    const k = Math.max(-1, Math.min(1, report.curvature[v] * diag * 0.12))
    return k > 0 ? mix(grey, [0.85, 0.25, 0.15], k) : mix(grey, [0.12, 0.35, 0.85], -k)
  }
  let source: ArrayLike<number> = renderArrays(mesh).source
  if (source.length !== drawn.count) {
    // Not the model's own points: match by place.
    const cell = Math.max(1e-3, diag * 2e-5)
    const key = (x: number, y: number, z: number): string => `${Math.round(x / cell)},${Math.round(y / cell)},${Math.round(z / cell)}`
    const by = new Map<string, number>()
    for (let v = 0; v < nv; v++) by.set(key(mesh.pos[v * 3], mesh.pos[v * 3 + 1], mesh.pos[v * 3 + 2]), v)
    source = Array.from({ length: drawn.count }, (_, i) => by.get(key(drawn.getX(i) * o.size.w, drawn.getY(i) * o.size.h, drawn.getZ(i) * o.size.d)) ?? 0)
  }
  const colors = new Float32Array(drawn.count * 3)
  const known = new Map<number, number[]>()
  for (let i = 0; i < drawn.count; i++) {
    let c = known.get(source[i])
    if (!c) known.set(source[i], (c = tint(source[i])))
    colors.set(c, i * 3)
  }
  return scene.pointColorPicture(o.id, colors)
}

let shownPicture: { key: string; canvas: HTMLCanvasElement | null } | null = null

/** Draws the chosen check over the view. The document's own pixels never have it. */
export function inspectOverlay(ctx: CanvasRenderingContext2D): void {
  const kind = threeState().inspect
  const scene = kind && activeScene()
  if (!kind || !scene) return
  const id = selectedObjectId()
  const key = `${scene.layer.id}|${kind}|${id}|${scene.drawKey()}`
  if (shownPicture?.key !== key) shownPicture = { key, canvas: inspectPicture(scene, kind, id && scene.getObject(id) ? id : null) }
  if (!shownPicture.canvas) return
  const o = editor.docToScreen(0, 0), z = editor.view.zoom
  ctx.drawImage(shownPicture.canvas, o.x, o.y, scene.width * z, scene.height * z)
}

const sceneOf = (id: string): SceneLayer => {
  const s = allScenes().find((x) => x.getObject(id))
  if (!s) throw new Error(`There is no 3D object with id "${id}". get_canvas_info lists them.`)
  return s
}

const canvasMiddle = (): Vec3 => ({ x: editor.width / 2, y: editor.height / 2, z: 0 })

/** The body tools as the panel and the AI bridge use them: every call is one undo step. */
export const bodyApi = {
  addSurface(spec: SurfaceSpec, look: Partial<ObjectData> & { name?: string }): { id: string; notes: string[] } {
    const parent = look.parent
    if (parent && !activeScene()?.getGroup(parent)) throw new Error(`There is no group "${parent}" on the active 3D layer.`)
    const { obj, notes } = newSurface(spec, { name: look.name ?? 'Surface', color: look.color ?? primaryHex(), finish: look.finish ?? 'gloss' }, canvasMiddle())
    Object.assign(obj, look)
    const scene = ensureScene()
    sceneEdit(scene, 'Surface through curves', () => scene.addObject(obj))
    threeState().set({ selectedId: obj.id })
    scene.render()
    return { id: obj.id, notes }
  },

  reshape(id: string, spec: SurfaceSpec, look: Partial<ObjectData>): { id: string; notes: string[] } {
    const scene = sceneOf(id), o = scene.getObject(id)!
    if (o.locked) throw new Error(`"${o.name}" is locked.`)
    const { patch, notes } = reshapeSurface(o, spec, canvasMiddle())
    sceneEdit(scene, 'Reshape surface', () => scene.updateObject(id, { ...patch, ...look }))
    scene.render()
    return { id, notes }
  },

  /** A surface through sweeps drawn as curves; they are hidden, not lost. */
  surfaceFromObjects(scene: SceneLayer, ids: string[]): { id: string; notes: string[] } {
    const base = new Matrix4()
    const curves = ids.map((id) => {
      const o = scene.getObject(id), m = scene.trueToWorld(id)
      if (!o?.path?.length || !m) throw new Error('Select curves made by sweeping along a path.')
      const from = o.origin ?? { x: 0, y: 0, z: 0 }
      // Even steps along the curve as it is drawn: a hand-drawn path has far more points than a
      // surface wants, a clicked one has few and bulges between them.
      const line = new CatmullRomCurve3(o.path.map((p) => new Vector3(p.x, p.y, p.z ?? 0)), !!o.closed, 'centripetal')
      const cornered = o.smooth === false && o.path.length <= 24
      const pts = cornered ? o.path : line.getSpacedPoints(16).slice(0, o.closed ? 16 : 17)
      return { points: pts.map((p) => scene.worldToDocPoint(up({ x: p.x + from.x, y: p.y + from.y, z: p.z + from.z }).applyMatrix4(m).applyMatrix4(base))).map((p, i) => ({ ...p, ...(cornered && (o.closed || (i > 0 && i < pts.length - 1)) ? { sharp: true } : {}) })) }
    })
    const first = scene.getObject(ids[0])!
    const closed = ids.every((id) => scene.getObject(id)!.closed)
    const { obj, notes } = newSurface({ curves, closed }, { name: 'Surface', color: first.color, finish: first.finish }, canvasMiddle())
    sceneEdit(scene, 'Surface through curves', () => {
      scene.addObject(obj)
      for (const id of ids) scene.updateObject(id, { visible: false })
    })
    threeState().set({ selectedId: obj.id, picked: [] })
    scene.render()
    return { id: obj.id, notes }
  },

  cutPanel(id: string, spec: PanelSpec): ReturnType<typeof cutPanels> {
    const r = cutPanels(sceneOf(id), id, spec)
    threeState().set({ selectedId: r.panels[0].hinge?.group ?? r.panels[0].panel, picked: [] })
    return r
  },

  checkSurface(ids: string[] | undefined, opts: { limit?: number; most?: number } = {}): { objects: CheckOut[]; smooth: boolean } {
    const list = ids?.length ? ids : allScenes().flatMap((s) => s.objects.filter((o) => o.visible !== false).map((o) => o.id))
    if (!list.length) throw new Error('There are no 3D objects to check.')
    const objects = list.map((id) => checkObject(sceneOf(id), id, opts.limit, opts.most))
    return { smooth: objects.every((o) => !o.bumps), objects }
  },

  picture(kind: InspectKind, id: string | null): HTMLCanvasElement {
    const scene = id ? sceneOf(id) : (activeScene() ?? allScenes()[0])
    if (!scene) throw new Error('There is no 3D layer to look at.')
    if (kind !== 'zebra' && !id) throw new Error(`The ${kind} picture shows one object: give its id.`)
    const c = inspectPicture(scene, kind, id)
    if (!c) throw new Error('That picture could not be drawn.')
    return c
  }
}
