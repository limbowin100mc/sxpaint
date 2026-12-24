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
  concatMeshes, fromGeometry, fromManifold, loopSubdivide, mat4, solidifyMesh, toGeometry, toManifold, transformMesh, triCount,
  type TriMesh
} from './mesh-ops'
import { getMesh } from './mesh-store'
import { catmullClark, faceCount, renderArrays, scalePoly, triangulate } from './poly'
import type { GeoSet, GeoCurves } from './geo/data'
import { hash } from './geo/eval'
import { lineBehind, ownPolygons, setFromTriangles } from './geo/given'
import { readsOf, type GeoJob, type JobShape } from './geo/job'
import type { GeoResult, GraphWant } from './geo/host'
import { getGraph } from './geo/store'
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
  /** Works geometry graphs out and keeps the answers. Without it their steps are left out. */
  graphs?: {
    ask(slot: string, want: GraphWant): GeoResult | null
    now(): { time: number; fps: number }
    /** A graph step as it is just now: its inputs may be keyframed. */
    inputs?(o: ObjectData, m: ModifierData): Record<string, unknown> | undefined
    /** One node's result to show instead of the graph's. */
    show?(o: ObjectData, m: ModifierData): GeoJob['show']
  }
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

// ── Geometry graphs ────────────────────────────────────────────────────────

/** The last step of the stack that is a graph, among those that count. */
function lastGraph(mods: ModifierData[]): number {
  for (let i = mods.length - 1; i >= 0; i--) if (mods[i].kind === 'nodes') return i
  return -1
}

/** A graph as the last step keeps its copies and materials; anything after it, or another object, gets one plain mesh. */
export function graphOnTop(o: ObjectData): ModifierData | undefined {
  const m = activeModifiers(o).at(-1)
  return m?.kind === 'nodes' && getGraph(m.graph) ? m : undefined
}

const slotOf = (o: ObjectData, m: ModifierData, joined: boolean): string => `${o.id}/${m.id}${joined ? '/plain' : ''}`
export const graphSlot = (o: ObjectData, m: ModifierData): string => slotOf(o, m, false)

/** How much larger the object is now than when its graph was worked out. */
export function graphScale(o: ObjectData, m: ModifierData): Vector3 {
  const b = m.base ?? o.size
  return new Vector3(Math.max(0.5, o.size.w) / Math.max(0.5, b.w), Math.max(0.5, o.size.h) / Math.max(0.5, b.h), Math.max(0.5, o.size.d) / Math.max(0.5, b.d))
}

/** An object's shape as a graph takes it, by the key of what it is made from. */
function shapeFor(o: ObjectData, key: string, ctx: ModifierContext, seen: Set<string>, known: (k: string) => boolean): JobShape {
  if (known(key)) return { key }
  let set: GeoSet | null = hasModifiers(o) ? null : ownPolygons(o, creaseOf(o))
  if (!set) {
    const r = hasModifiers(o) ? evaluateTrue(o, ctx, [], new Set(seen)) : { mesh: baseMesh(o), crease: creaseOf(o) }
    set = setFromTriangles(r.mesh, r.crease)
  }
  const curves: GeoCurves | undefined = lineBehind(o)
  return { key, set, ...(curves ? { curves } : {}) }
}

/** The newest answer of a graph step, asking for the right one if that isn't it. */
export function askGraph(o: ObjectData, m: ModifierData, joined: boolean, ctx: ModifierContext, seen = new Set<string>()): GeoResult | null {
  const graph = getGraph(m.graph)
  if (!graph || !ctx.graphs) return null
  const now = ctx.graphs.now(), show = joined ? undefined : ctx.graphs.show?.(o, m)
  const given = { ...m.inputs, ...ctx.graphs.inputs?.(o, m) }
  // The object before this step, at the size the graph works at.
  const all = o.modifiers ?? [], before: ObjectData = { ...o, size: m.base ?? o.size, modifiers: all.slice(0, all.findIndex((x) => x.id === m.id)) }
  const reads = readsOf(graph, given), inner = new Set(seen).add(o.id)
  const selfKey = reads.self ? modifiedKey(before, ctx, new Set(seen)) : 'nothing'
  const scale = graphScale(o, m), into = ctx.trueFrame(o.id).multiply(new Matrix4().makeScale(scale.x, scale.y, scale.z)).invert()
  const others = new Map<string, { o: ObjectData; key: string; matrix: Matrix4 }>(), members: Record<string, string[]> = {}
  for (const id of reads.objects) {
    members[id] = []
    for (const x of ctx.operandObjects(id)) {
      if (inner.has(x.id)) continue
      members[id].push(x.id)
      if (!others.has(x.id)) others.set(x.id, { o: x, key: modifiedKey(x, ctx, new Set(inner)), matrix: into.clone().multiply(ctx.trueFrame(x.id)) })
    }
  }
  const time = reads.time ? Math.round(now.time * now.fps) / now.fps : 0
  const key = hash([
    m.graph, JSON.stringify(given), selfKey, JSON.stringify(members), ...[...others].map(([id, x]) => `${id}:${x.o.name}:${x.key}:${matrixKey(x.matrix)}`),
    reads.time ? `${time}@${now.fps}` : '', joined ? 'plain' : '', show ? JSON.stringify(show) : ''
  ].join('|'))
  return ctx.graphs.ask(slotOf(o, m, joined), {
    key, reads,
    job: (known) => ({
      key, graph, given, time, fps: now.fps, joined, show, members,
      self: reads.self ? shapeFor(before, selfKey, ctx, seen, known) : { key: selfKey },
      objects: [...others].map(([id, x]) => ({ ...shapeFor(x.o, x.key, ctx, inner, known), id, name: x.o.name, matrix: x.matrix.toArray(), size: [x.o.size.w, x.o.size.h, x.o.size.d] as [number, number, number] }))
    })
  })
}

/** Changes exactly when the modified geometry changes: the object, its steps, and every object its booleans use. */
export function modifiedKey(o: ObjectData, ctx: ModifierContext, seen = new Set<string>()): string {
  const active = activeModifiers(o), at = ctx.graphs ? lastGraph(active) : -1
  let base = `${geometryKey(o)}|${sizeKey(o)}`, mods = active
  if (at >= 0) {
    // A graph's answer already stands for everything before it.
    const answer = askGraph(o, active[at], true, ctx, seen)
    if (answer?.joined) {
      base = `geo:${answer.key}|${sizeKey(o)}`
      mods = active.slice(at + 1)
    }
  }
  if (!mods.length) return base
  seen.add(o.id)
  const parts = [base, JSON.stringify(mods), needsManifold(o) ? (manifoldNow() ? 'm1' : 'm0') : '']
  for (const m of mods) {
    if ((m.kind !== 'boolean' && m.kind !== 'scatter') || !m.object) continue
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
  return m.kind === 'nodes' ? 'Geometry nodes' : m.kind === 'subdivision' ? 'Smoothing' : m.kind[0].toUpperCase() + m.kind.slice(1)
}

/** The object with its modifiers, in true space. */
function evaluateTrue(o: ObjectData, ctx: ModifierContext, issues: string[], seen: Set<string>): { mesh: TriMesh; crease: number } {
  const lib = manifoldNow()
  let mods = activeModifiers(o)
  const at = lastGraph(mods), answer = at >= 0 ? askGraph(o, mods[at], true, ctx, seen) : null
  let work: Work
  if (answer?.joined) {
    const k = graphScale(o, mods[at]), { pos, tri, uv, crease, copies } = answer.joined
    issues.push(...answer.issues)
    if (copies > 1 && at < mods.length - 1) issues.push(`The ${copies.toLocaleString('en')} copies the graph makes became one mesh, because ${label(mods[at + 1])} comes after it.`)
    work = new Work(lib, transformMesh({ pos, tri, uv }, new Matrix4().makeScale(k.x, k.y, k.z)), crease)
    mods = mods.slice(at + 1)
  } else {
    if (answer) issues.push(...answer.issues)
    work = new Work(lib, baseMesh(o), creaseOf(o))
  }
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
    case 'scatter': {
      if (!m.object) {
        issues.push('Scatter left out: it has no surface to sit on.')
        return
      }
      const others = ctx.operandObjects(m.object).filter((x) => x.id !== o.id)
      if (!others.length) {
        issues.push(`Scatter left out: there is no object or group "${m.object}" on this layer.`)
        return
      }
      const frame = ctx.trueFrame(o.id).invert()
      const surfaces: TriMesh[] = []
      for (const other of others) {
        if (seen.has(other.id)) {
          issues.push(`Scatter left out ${other.name}: it already uses ${o.name}, which would go round in a circle.`)
          continue
        }
        surfaces.push(transformMesh(operandMesh(other, ctx, issues, seen).mesh, frame.clone().multiply(ctx.trueFrame(other.id))))
      }
      if (!surfaces.length) return
      const piece = work.asMesh()
      let count = Math.max(1, Math.min(5000, Math.round(m.count ?? 50)))
      const per = Math.max(1, triCount(piece))
      if (count * per > MAX_TRIANGLES) {
        count = Math.max(1, Math.floor(MAX_TRIANGLES / per))
        issues.push(`Scatter cut to ${count} copies: more would pass ${MAX_TRIANGLES.toLocaleString('en')} triangles.`)
      }
      const mats = scatterTransforms(piece, surfaces, count, m)
      if (!mats.length) {
        issues.push(m.facing === 'up' ? `Scatter: no face of the surface points up.` : `Scatter: the surface has no area.`)
        return
      }
      work.setMesh(concatMeshes(mats.map((t) => transformMesh(piece, t))))
      return
    }
    case 'nodes':
      if (!getGraph(m.graph)) issues.push('Geometry nodes left out: the graph is missing.')
      // Otherwise its answer is on the way, and the shape so far shows until then.
      return
    case 'solidify': {
      const t = Math.max(0.1, m.thickness ?? 10)
      work.setMesh(solidifyMesh(work.asMesh(), t))
      return
    }
    case 'subdivision': {
      // A model with creased edges smooths by its own polygons, which know them. Older ones go on as they were.
      const cage = o.modifiers?.find((x) => x.enabled !== false) === m && !o.deform && o.shape === 'mesh' && o.mesh ? getMesh(o.mesh)?.poly : undefined
      if (cage?.crease?.w.length) {
        const own = scalePoly(cage, Math.max(0.5, o.size.w), Math.max(0.5, o.size.h), Math.max(0.5, o.size.d))
        let steps = Math.max(1, Math.min(4, Math.round(m.levels ?? 2)))
        while (steps > 0 && faceCount(own) * 2 * 4 ** steps > MAX_TRIANGLES) steps--
        const fine = catmullClark(own, steps)
        // Points on a sharp line are doubled so it shades sharp however little it bends, unless a later step needs a closed mesh.
        const last = activeModifiers(o).length === 1
        const shown = last ? renderArrays({ ...fine, smooth: 180 }) : null
        const tri = shown ? Uint32Array.from(shown.indices) : Uint32Array.from(triangulate(fine).corners, (c) => fine.verts[c])
        work.setMesh({ pos: shown ? shown.positions : Float32Array.from(fine.pos), tri, uv: new Float32Array(tri.length * 2) })
        work.crease = 89
        return
      }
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

/** Seeded random numbers in [0, 1). */
function mulberry(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Where each scattered copy goes: points spread over the surfaces by area, each copy
 * standing on its base (lowest point along y) with y along the face's normal.
 */
export function scatterTransforms(piece: TriMesh, surfaces: TriMesh[], count: number, m: Pick<ModifierData, 'seed' | 'scale' | 'turn' | 'facing' | 'align'>): Matrix4[] {
  // Every face that may hold a copy, with its area so far (a running total to pick from).
  const faces: { mesh: TriMesh; t: number; at: number }[] = []
  let total = 0
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), n = new Vector3()
  const corner = (mesh: TriMesh, t: number, k: number, out: Vector3): Vector3 => {
    const i = mesh.tri[t * 3 + k] * 3
    return out.set(mesh.pos[i], mesh.pos[i + 1], mesh.pos[i + 2])
  }
  for (const mesh of surfaces) {
    for (let t = 0; t < mesh.tri.length / 3; t++) {
      corner(mesh, t, 0, a)
      corner(mesh, t, 1, b)
      corner(mesh, t, 2, c)
      n.subVectors(b, a).cross(c.sub(a))
      const area = n.length() / 2
      if (area < 1e-6) continue
      if (m.facing === 'up' && n.y / (2 * area) < 0.5) continue
      total += area
      faces.push({ mesh, t, at: total })
    }
  }
  if (!faces.length) return []
  let minY = Infinity
  for (let i = 1; i < piece.pos.length; i += 3) minY = Math.min(minY, piece.pos[i])
  if (!Number.isFinite(minY)) minY = 0
  const rand = mulberry(Math.round(m.seed ?? 1) * 7919 + 17)
  const [s0, s1] = m.scale ?? [0.7, 1.3]
  const turn = ((m.turn ?? 360) * Math.PI) / 180
  const up = new Vector3(0, 1, 0), q = new Quaternion(), spin = new Quaternion(), p = new Vector3()
  const out: Matrix4[] = []
  for (let i = 0; i < count; i++) {
    // Binary search the running total for a face, then a uniform point on it.
    const r = rand() * total
    let lo = 0, hi = faces.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (faces[mid].at < r) lo = mid + 1
      else hi = mid
    }
    const f = faces[lo]
    corner(f.mesh, f.t, 0, a)
    corner(f.mesh, f.t, 1, b)
    corner(f.mesh, f.t, 2, c)
    let u = rand(), v = rand()
    if (u + v > 1) [u, v] = [1 - u, 1 - v]
    p.copy(a).addScaledVector(b.clone().sub(a), u).addScaledVector(c.clone().sub(a), v)
    n.subVectors(b, a).cross(c.sub(a)).normalize()
    if (m.align === false) q.identity()
    else q.setFromUnitVectors(up, n)
    spin.setFromAxisAngle(up, (rand() - 0.5) * turn)
    const k = s0 + (s1 - s0) * rand()
    // Turned and sized about its base, then set on the point.
    out.push(new Matrix4().compose(p, q.clone().multiply(spin), new Vector3(k, k, k)).multiply(new Matrix4().makeTranslation(0, -minY, 0)))
  }
  return out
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

/** Every object the object's booleans, scatters and graphs use, directly or through other steps. */
export function booleanSources(o: ObjectData, ctx: ModifierContext): Set<string> {
  const out = new Set<string>()
  const walk = (x: ObjectData): void => {
    for (const m of activeModifiers(x)) {
      const graph = m.kind === 'nodes' ? getGraph(m.graph) : undefined
      const used = graph ? readsOf(graph, m.inputs ?? {}).objects : (m.kind === 'boolean' || m.kind === 'scatter') && m.object ? [m.object] : []
      for (const other of used.flatMap((id) => ctx.operandObjects(id))) {
        if (out.has(other.id) || other.id === o.id) continue
        out.add(other.id)
        walk(other)
      }
    }
  }
  walk(o)
  return out
}
