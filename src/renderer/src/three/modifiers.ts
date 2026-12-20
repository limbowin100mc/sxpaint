// Runs an object's modifier stack. The object's own shape is built at its
// pixel size around its centre ("true space"), each enabled step changes it in
// turn, and the result is divided by the size again so the mesh scale works as
// before. The result may reach past the object's own box (an array grows it).
//
// Booleans, arrays and mirrors use Manifold, which keeps every result a closed
// solid; smoothing, rounding and shells work on plain triangle meshes.

import { BufferGeometry, CatmullRomCurve3, Matrix4, Quaternion, Vector3 } from 'three'
import type { Manifold, ManifoldToplevel } from 'manifold-3d'
import { geometryKey, objectGeometry } from './build'
import { manifoldError, manifoldNow } from './manifold'
import {
  fromGeometry, fromManifold, loopSubdivide, mat4, solidifyMesh, toGeometry, toManifold, transformMesh, triCount,
  type TriMesh
} from './mesh-ops'
import type { Axis, ModifierData, ObjectData, Vec3 } from './types'

const DEG = Math.PI / 180
/** Above this many triangles a smoothing step is cut back, so one object can't stall the app. */
export const MAX_TRIANGLES = 600_000

export interface ModifierContext {
  getObject(id: string): ObjectData | undefined
  /** The objects a boolean uses for `id`: the object, or every object inside a group. */
  operandObjects(id: string): ObjectData[]
  /** Where an object's true space sits in the scene: its groups, position and turn, not its size. */
  trueFrame(id: string): Matrix4
}

export interface ModifierResult {
  geometry: BufferGeometry
  /** Problems with steps that were left out, for the panel and the AI. */
  issues: string[]
}

export function activeModifiers(o: ObjectData): ModifierData[] {
  return (o.modifiers ?? []).filter((m) => m.enabled !== false)
}

/** A stack with every length in it (offsets, centres, paths, thickness, width) times k, as when the object is resized. */
export function scaleModifiers(list: ModifierData[], k: number): ModifierData[] {
  const v = (p: Vec3): Vec3 => ({ x: p.x * k, y: p.y * k, z: p.z * k })
  return list.map((m) => ({
    ...m,
    ...(m.offset ? { offset: v(m.offset) } : {}),
    ...(m.center ? { center: v(m.center) } : {}),
    ...(m.path ? { path: m.path.map(v) } : {}),
    ...(m.thickness !== undefined ? { thickness: m.thickness * k } : {}),
    ...(m.width !== undefined ? { width: m.width * k } : {})
  }))
}

/** A curve with its points and handles moved and scaled: p·k + d. */
export function mapCurve<C extends { points: { x: number; y: number; z?: number; in?: Vec3; out?: Vec3 }[] }>(c: C, k: number, d: { x: number; y: number; z?: number } = { x: 0, y: 0 }): C {
  const h = (v: Vec3 | undefined): Vec3 | undefined => v && { x: v.x * k, y: v.y * k, z: v.z * k }
  return {
    ...c,
    points: c.points.map((p) => ({
      ...p,
      x: p.x * k + d.x,
      y: p.y * k + d.y,
      ...(p.z !== undefined || d.z ? { z: (p.z ?? 0) * k + (d.z ?? 0) } : {}),
      ...(p.in ? { in: h(p.in) } : {}),
      ...(p.out ? { out: h(p.out) } : {})
    }))
  }
}

export function hasModifiers(o: ObjectData): boolean {
  return activeModifiers(o).length > 0
}

const SOLID_STEPS = new Set(['boolean', 'array', 'mirror', 'bevel'])

function needsManifold(o: ObjectData): boolean {
  return activeModifiers(o).some((m) => SOLID_STEPS.has(m.kind))
}

function sizeKey(o: ObjectData): string {
  return `${o.size.w.toFixed(2)}x${o.size.h.toFixed(2)}x${o.size.d.toFixed(2)}`
}

function matrixKey(m: Matrix4): string {
  return m.elements.map((v) => (Math.abs(v) < 1e-9 ? '0' : v.toFixed(3))).join(',')
}

/** Changes exactly when the modified geometry changes: the object, its steps, and every object its booleans use. */
export function modifiedKey(o: ObjectData, ctx: ModifierContext, seen = new Set<string>()): string {
  const base = `${geometryKey(o)}|${sizeKey(o)}`
  const mods = activeModifiers(o)
  if (!mods.length) return base
  seen.add(o.id)
  const parts = [base, JSON.stringify(mods), needsManifold(o) ? (manifoldNow() ? 'm1' : 'm0') : '']
  for (const m of mods) {
    if (m.kind !== 'boolean' || !m.object) continue
    for (const other of ctx.operandObjects(m.object)) {
      if (seen.has(other.id)) {
        parts.push(`loop:${other.id}`)
        continue
      }
      const rel = ctx.trueFrame(o.id).invert().multiply(ctx.trueFrame(other.id))
      parts.push(`${other.id}:${modifiedKey(other, ctx, new Set(seen))}:${matrixKey(rel)}`)
    }
  }
  seen.delete(o.id)
  return parts.join('|')
}

/** How sharp an edge must be before shading shows it, for the object's own surface. */
function creaseOf(o: ObjectData): number {
  if (o.shape === 'doodle') return (o.edge ?? 'soft') === 'soft' ? 75 : 45
  return 40
}

const meshCache = new Map<string, { mesh: TriMesh; crease: number }>()

function remember(key: string, m: { mesh: TriMesh; crease: number }): void {
  meshCache.delete(key)
  meshCache.set(key, m)
  while (meshCache.size > 48) meshCache.delete(meshCache.keys().next().value!)
}

/** The object's own shape, before modifiers, in true space. */
function baseMesh(o: ObjectData): TriMesh {
  const geo = objectGeometry(o)
  const m = fromGeometry(geo, new Vector3(Math.max(0.5, o.size.w), Math.max(0.5, o.size.h), Math.max(0.5, o.size.d)))
  if (!geo.userData.shared) geo.dispose()
  return m
}

/** Doc directions (y down) to three.js ones (y up). */
function v3(p: Vec3 | undefined, fallback: Vector3 = new Vector3()): Vector3 {
  return p ? new Vector3(p.x || 0, -(p.y || 0), p.z || 0) : fallback.clone()
}

function axisVector(a: Axis | undefined): Vector3 {
  return a === 'x' ? new Vector3(1, 0, 0) : a === 'z' ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0)
}

/** The placements of an array's copies, the first one the original. */
export function arrayTransforms(m: ModifierData): Matrix4[] {
  const n = Math.max(1, Math.min(1000, Math.round(m.count ?? 2)))
  const out: Matrix4[] = []
  const mode = m.mode ?? 'linear'
  if (mode === 'radial') {
    const angle = m.angle ?? 360
    const full = Math.abs(angle) >= 359.999
    const step = (angle * DEG) / (full || n < 2 ? n : n - 1)
    const c = v3(m.center)
    const axis = axisVector(m.axis)
    for (let i = 0; i < n; i++) {
      out.push(new Matrix4().makeTranslation(c.x, c.y, c.z).multiply(new Matrix4().makeRotationAxis(axis, -step * i)).multiply(new Matrix4().makeTranslation(-c.x, -c.y, -c.z)))
    }
  } else if (mode === 'curve') {
    const pts = (m.path ?? []).map((p) => v3(p))
    if (pts.length < 2) return [new Matrix4()]
    const curve = new CatmullRomCurve3(pts, false, 'centripetal')
    const t0 = curve.getTangentAt(0).normalize()
    for (let i = 0; i < n; i++) {
      const u = n < 2 ? 0 : i / (n - 1)
      const p = curve.getPointAt(u)
      const mat = new Matrix4().makeTranslation(p.x, p.y, p.z)
      if (m.align !== false) mat.multiply(new Matrix4().makeRotationFromQuaternion(new Quaternion().setFromUnitVectors(t0, curve.getTangentAt(u).normalize())))
      out.push(mat)
    }
  } else {
    const off = v3(m.offset, new Vector3(100, 0, 0))
    for (let i = 0; i < n; i++) out.push(new Matrix4().makeTranslation(off.x * i, off.y * i, off.z * i))
  }
  return out
}

/** The geometry being changed, as a plain mesh or a Manifold solid, converted only when a step needs the other. */
class Work {
  private mesh: TriMesh | null
  private solid: Manifold | null = null
  constructor(
    private lib: ManifoldToplevel | null,
    mesh: TriMesh,
    public crease: number
  ) {
    this.mesh = mesh
  }
  asMesh(): TriMesh {
    if (!this.mesh) {
      this.mesh = fromManifold(this.solid!)
      this.solid!.delete()
      this.solid = null
    }
    return this.mesh
  }
  asSolid(): Manifold {
    if (!this.solid) this.solid = toManifold(this.lib!, this.mesh!, this.crease)
    return this.solid
  }
  setMesh(m: TriMesh): void {
    this.solid?.delete()
    this.solid = null
    this.mesh = m
  }
  setSolid(s: Manifold): void {
    if (this.solid && this.solid !== s) this.solid.delete()
    this.solid = s
    this.mesh = null
  }
  dispose(): void {
    this.solid?.delete()
    this.solid = null
  }
}

function label(m: ModifierData): string {
  return m.kind === 'subdivision' ? 'Smoothing' : m.kind[0].toUpperCase() + m.kind.slice(1)
}

/** The object with its modifiers, in true space. */
function evaluateTrue(o: ObjectData, ctx: ModifierContext, issues: string[], seen: Set<string>): { mesh: TriMesh; crease: number } {
  const lib = manifoldNow()
  const mods = activeModifiers(o)
  const work = new Work(lib, baseMesh(o), creaseOf(o))
  seen.add(o.id)
  try {
    for (const m of mods) {
      if (SOLID_STEPS.has(m.kind) && !lib) {
        issues.push(manifoldError() ? `${label(m)} is off: the geometry library didn't load (${manifoldError()!.message}).` : `${label(m)} is waiting for the geometry library to load.`)
        continue
      }
      try {
        applyStep(o, m, work, lib, ctx, issues, seen)
      } catch (err) {
        const msg = (err as Error)?.message ?? String(err)
        issues.push(/NotManifold|manifold/i.test(msg) ? `${label(m)} left out: ${o.name} isn't a closed solid.` : `${label(m)} left out: ${msg}`)
        // The step may have left the work half done: start again from the last plain mesh, or the object's own shape.
        try {
          work.asMesh()
        } catch {
          work.setMesh(baseMesh(o))
        }
      }
    }
    return { mesh: work.asMesh(), crease: work.crease }
  } finally {
    work.dispose()
    seen.delete(o.id)
  }
}

function applyStep(
  o: ObjectData, m: ModifierData, work: Work, lib: ManifoldToplevel | null, ctx: ModifierContext, issues: string[], seen: Set<string>
): void {
  switch (m.kind) {
    case 'array': {
      const mats = arrayTransforms(m)
      if (mats.length < 2) return
      const s = work.asSolid()
      const copies = mats.map((t) => s.transform(mat4(t)))
      const all = lib!.Manifold.union(copies)
      for (const c of copies) c.delete()
      work.setSolid(all)
      return
    }
    case 'mirror': {
      let s = work.asSolid()
      // The mirror planes go through `center` (the object's centre by default), so half a shape can be mirrored into a whole one.
      const c = v3(m.center)
      for (const a of new Set(m.axes?.length ? m.axes : (['x'] as Axis[]))) {
        const n = axisVector(a)
        const moved = s.translate([-c.x, -c.y, -c.z])
        const turned = moved.mirror([n.x, n.y, n.z])
        const flipped = turned.translate([c.x, c.y, c.z])
        moved.delete()
        turned.delete()
        const both = s.add(flipped)
        flipped.delete()
        work.setSolid(both)
        s = both
      }
      return
    }
    case 'boolean': {
      if (!m.object) {
        issues.push('Boolean left out: it has no object to use.')
        return
      }
      const others = ctx.operandObjects(m.object).filter((x) => x.id !== o.id)
      if (!others.length) {
        issues.push(`Boolean left out: there is no object or group "${m.object}" on this layer.`)
        return
      }
      const parts: Manifold[] = []
      const frame = ctx.trueFrame(o.id).invert()
      for (const other of others) {
        if (seen.has(other.id)) {
          issues.push(`Boolean left out: ${other.name} already uses ${o.name}, which would go round in a circle.`)
          continue
        }
        const res = operandMesh(other, ctx, issues, seen)
        const placed = transformMesh(res.mesh, frame.clone().multiply(ctx.trueFrame(other.id)))
        try {
          parts.push(toManifold(lib!, placed, res.crease))
        } catch {
          issues.push(`Boolean left out ${other.name}: it isn't a closed solid.`)
        }
      }
      if (!parts.length) return
      const tool = parts.length === 1 ? parts[0] : lib!.Manifold.union(parts)
      if (tool !== parts[0]) for (const p of parts) p.delete()
      const s = work.asSolid()
      const op = m.operation ?? 'difference'
      const out = op === 'union' ? s.add(tool) : op === 'intersect' ? s.intersect(tool) : s.subtract(tool)
      tool.delete()
      if (out.isEmpty()) issues.push(`Boolean: nothing of ${o.name} is left.`)
      work.setSolid(out)
      return
    }
    case 'solidify': {
      const t = Math.max(0.1, m.thickness ?? 10)
      work.setMesh(solidifyMesh(work.asMesh(), t))
      return
    }
    case 'subdivision': {
      let mesh = work.asMesh()
      let levels = Math.max(1, Math.min(4, Math.round(m.levels ?? 2)))
      while (levels > 0 && triCount(mesh) * 4 ** levels > MAX_TRIANGLES) levels--
      if (levels < Math.round(m.levels ?? 2)) issues.push(`Smoothing cut to ${levels} step${levels === 1 ? '' : 's'}: more would pass ${MAX_TRIANGLES.toLocaleString('en')} triangles.`)
      for (let i = 0; i < levels; i++) mesh = loopSubdivide(mesh, m.sharp)
      work.setMesh(mesh)
      work.crease = m.sharp !== undefined ? Math.min(m.sharp, 60) : 89
      return
    }
    case 'bevel': {
      // Even, fine triangles first (width-sized), then two smoothing steps: every sharp edge rounds over about the width, flat faces stay flat.
      const width = Math.max(0.5, m.width ?? 4)
      const s = work.asSolid()
      let len = width
      const box = s.boundingBox()
      const area = 2 * ((box.max[0] - box.min[0]) * (box.max[1] - box.min[1]) + (box.max[1] - box.min[1]) * (box.max[2] - box.min[2]) + (box.max[0] - box.min[0]) * (box.max[2] - box.min[2]))
      // Keep the result under the limit: two smoothing steps multiply the triangles by 16.
      const estimate = (l: number): number => (area / (l * l * 0.43) + s.numTri()) * 16
      while (estimate(len) > MAX_TRIANGLES) len *= 1.25
      if (len > width * 1.01) issues.push(`Bevel is coarser than ${width} px on ${o.name}: a finer one would pass ${MAX_TRIANGLES.toLocaleString('en')} triangles.`)
      const fine = s.refineToLength(len)
      let mesh = fromManifold(fine)
      fine.delete()
      mesh = loopSubdivide(loopSubdivide(mesh))
      work.setMesh(mesh)
      work.crease = 60
      return
    }
  }
}

function operandMesh(o: ObjectData, ctx: ModifierContext, issues: string[], seen: Set<string>): { mesh: TriMesh; crease: number } {
  if (!hasModifiers(o)) return { mesh: baseMesh(o), crease: creaseOf(o) }
  const key = modifiedKey(o, ctx)
  const hit = meshCache.get(key)
  if (hit) return hit
  const res = evaluateTrue(o, ctx, issues, seen)
  remember(key, res)
  return res
}

/** The object's geometry with its modifiers, divided by its size like objectGeometry's. */
export function modifiedGeometry(o: ObjectData, ctx: ModifierContext): ModifierResult {
  const issues: string[] = []
  const res = evaluateTrue(o, ctx, issues, new Set())
  remember(modifiedKey(o, ctx), res)
  const size = new Vector3(Math.max(0.5, o.size.w), Math.max(0.5, o.size.h), Math.max(0.5, o.size.d))
  const geometry = toGeometry(res.mesh, size, res.crease)
  return { geometry, issues }
}

/** Every object the object's booleans use, directly or through other booleans. */
export function booleanSources(o: ObjectData, ctx: ModifierContext): Set<string> {
  const out = new Set<string>()
  const walk = (x: ObjectData): void => {
    for (const m of activeModifiers(x)) {
      if (m.kind !== 'boolean' || !m.object) continue
      for (const other of ctx.operandObjects(m.object)) {
        if (out.has(other.id) || other.id === o.id) continue
        out.add(other.id)
        walk(other)
      }
    }
  }
  walk(o)
  return out
}
