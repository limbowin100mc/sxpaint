// Draws what a graph made besides the object's own mesh: pieces with a
// material of their own, and copies, which stay copies: one mesh on the
// graphics card, drawn as many times as there are places for it.

import { BufferAttribute, BufferGeometry, InstancedBufferAttribute, InstancedMesh, Matrix4, Mesh, Vector3, type Material, type MeshPhysicalMaterial, type Object3D } from 'three'
import { disposeMaterial, makeMaterial, materialKey, type MaterialSpec } from '../renderer'
import { MATERIAL_LIBRARY, type LibraryMaterial } from '../materials'
import { CARBON_LIBRARY, METAL_LIBRARY, metalFromWords, namedLook } from '../metals'
import type { Finish, MaterialData, ObjectData } from '../types'
import type { GeoPart, GeoResult } from './host'
import type { GeoLook } from './looks'

// ── The materials ──────────────────────────────────────────────────────────

/** Materials the user saved; api.ts fills this in once it has read them. */
export const savedLooks: { list: LibraryMaterial[]; load: (() => void) | null } = { list: [], load: null }

const plain = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
let names: Map<string, LibraryMaterial> | null = null
export function lookNamed(name: string): LibraryMaterial | null {
  const w = plain(name)
  const mine = savedLooks.list.find((m) => plain(m.id) === w || plain(m.label) === w)
  if (mine) return mine
  names ??= new Map([...METAL_LIBRARY, ...CARBON_LIBRARY, ...MATERIAL_LIBRARY].flatMap((m) => [[plain(m.label), m], [plain(m.id), m]] as [string, LibraryMaterial][]))
  const hit = names.get(w)
  if (hit) return hit
  const metal = metalFromWords(name)
  return metal ? namedLook(metal) : null
}

/** The object's look as one of its pieces wears it. `p`: which piece, for the colours at its corners and whether its inside shows. */
function specOf(look: GeoLook | null, o: ObjectData, p: GeoPart, get: (id: string) => ObjectData | undefined, issues: string[]): MaterialSpec {
  const wear = (x: MaterialSpec): MaterialSpec => ({
    color: x.color, finish: x.finish, gradient: x.gradient, pattern: x.pattern, surface: x.surface, glow: x.glow, opacity: x.opacity ?? o.opacity, shape: 'mesh',
    // How far relief stands out is geometry, which pieces of a graph don't have.
    material: x.material?.displacement ? { ...x.material, displacement: undefined } : x.material, ...(p.colored ? { tinted: true } : {}), ...(p.open ? { open: true } : {})
  })
  if (!look) return wear(o)
  if (look.object !== undefined) {
    const other = look.object ? get(look.object) : undefined
    if (!other) issues.push(look.object ? `Material: there is no object "${look.object}" on this layer to look like.` : 'Material: choose the object to look like.')
    return wear(other ?? o)
  }
  if (look.preset !== undefined) {
    const m = lookNamed(look.preset)
    if (m) return wear({ color: m.color ?? o.color, finish: m.finish, material: m.material })
    issues.push(`Material: the library has nothing called "${look.preset}".`)
    savedLooks.load?.()
    return wear(o)
  }
  const material: MaterialData = {}
  for (const k of ['roughness', 'metalness', 'clearcoat', 'transmission'] as const) if (look[k] !== undefined) material[k] = look[k]
  return wear({ color: look.color ?? '#ffffff', finish: (look.finish ?? 'soft-plastic') as Finish, glow: look.glow, ...(Object.keys(material).length ? { material } : {}) })
}

// ── The pieces ─────────────────────────────────────────────────────────────

export interface Dressed {
  key: string
  spec: MaterialSpec
  material: Material
  /** The path tracer's version, made when it is first needed. */
  path?: MeshPhysicalMaterial
  px?: number
}
export interface Extra {
  mesh: Mesh
  part: GeoPart
  /** Null: it wears whatever the object's own mesh wears just then. */
  own: Dressed | null
}
export interface GraphDraw {
  result: GeoResult
  extras: Extra[]
  looks: Map<string, Dressed>
  issues: string[]
  /** All of it as one mesh, once something asked for that. */
  whole?: BufferGeometry
}

/** The piece that can be the object's own mesh: standing once, in the object's own material. */
export const mainPart = (r: GeoResult): GeoPart | undefined => r.parts.find((p) => !p.copies && !p.look)

const EMPTY = (): BufferGeometry => {
  const g = new BufferGeometry()
  for (const [name, w] of [['position', 3], ['normal', 3], ['uv', 2]] as const) g.setAttribute(name, new BufferAttribute(new Float32Array(0), w))
  return g
}

/** The object's own mesh from a graph: like any other's, fitted by the size it was made at. */
export function mainGeometry(r: GeoResult | null, base: { w: number; h: number; d: number }): BufferGeometry {
  const from = r && mainPart(r)?.geometry
  if (!from) return EMPTY()
  const g = new BufferGeometry(), k = [Math.max(0.5, base.w), Math.max(0.5, base.h), Math.max(0.5, base.d)]
  const pos = (from.getAttribute('position').array as Float32Array).slice(), nor = (from.getAttribute('normal').array as Float32Array).slice()
  for (let i = 0; i < pos.length; i += 3) {
    let l = 0
    for (let a = 0; a < 3; a++) {
      pos[i + a] /= k[a]
      nor[i + a] *= k[a]
      l += nor[i + a] ** 2
    }
    l = Math.sqrt(l) || 1
    for (let a = 0; a < 3; a++) nor[i + a] /= l
  }
  g.setAttribute('position', new BufferAttribute(pos, 3))
  g.setAttribute('normal', new BufferAttribute(nor, 3))
  // Attributes of its own: disposing shared ones would take them from the piece.
  g.setAttribute('uv', new BufferAttribute((from.getAttribute('uv').array as Float32Array).slice(), 2))
  const c = from.getAttribute('color')
  if (c) g.setAttribute('color', new BufferAttribute((c.array as Float32Array).slice(), 3))
  g.setIndex(new BufferAttribute((from.index!.array as Uint32Array).slice(), 1))
  return g
}

const first = (m: Material | Material[]): Material => (Array.isArray(m) ? m[0] : m)

export interface DrawnBy {
  mesh: Mesh
  get: (id: string) => ObjectData | undefined
  /** What every mesh of an object has: shadows, picking, fitting its glass. */
  prepare: (m: Mesh) => void
}

/** Brings the pieces beside `by.mesh` in line with an answer; what didn't change stays as it is. */
export function drawGraph(was: GraphDraw | undefined, r: GeoResult, o: ObjectData, base: { w: number; h: number; d: number }, by: DrawnBy): GraphDraw {
  const main = mainPart(r), issues: string[] = [], looks = new Map<string, Dressed>(), left = [...(was?.extras ?? [])], extras: Extra[] = []
  const mainColored = !!main?.colored, mainOpen = !!main?.open
  const dress = (p: GeoPart): Dressed | null => {
    if (!p.look && p.colored === mainColored && p.open === mainOpen) return null
    const slot = `${JSON.stringify(p.look)}|${p.colored}|${p.open}`, done = looks.get(slot)
    if (done) return done
    const spec = specOf(p.look, o, p, by.get, issues), key = materialKey(spec), had = was?.looks.get(slot)
    const d = had?.key === key ? had : { key, spec, material: makeMaterial(spec) }
    looks.set(slot, d)
    return d
  }
  for (const part of r.parts) {
    if (part === main) continue
    const own = dress(part)
    const at = left.findIndex((e) => e.part.piece === part.piece && e.part.copies === part.copies && e.part.tints === part.tints)
    let mesh = at >= 0 ? left.splice(at, 1)[0].mesh : null
    if (!mesh) {
      if (part.copies) {
        const many = new InstancedMesh(part.geometry, undefined, 0)
        many.instanceMatrix = new InstancedBufferAttribute(part.copies, 16)
        many.count = part.copies.length / 16
        if (part.tints) many.instanceColor = new InstancedBufferAttribute(part.tints, 3)
        mesh = many
      } else mesh = new Mesh(part.geometry)
      by.prepare(mesh)
      by.mesh.add(mesh)
    }
    // Its places are in true pixels; the object's mesh is scaled by its size.
    mesh.scale.set(1 / Math.max(0.5, base.w), 1 / Math.max(0.5, base.h), 1 / Math.max(0.5, base.d))
    if (own) Object.defineProperty(mesh, 'material', { value: own.material, writable: true, configurable: true, enumerable: true })
    else Object.defineProperty(mesh, 'material', { get: () => first(by.mesh.material), set: () => {}, configurable: true, enumerable: true })
    extras.push({ mesh, part, own })
  }
  for (const e of left) dropExtra(e)
  for (const [slot, d] of was?.looks ?? []) if (looks.get(slot) !== d) dropDressed(d)
  return { result: r, extras, looks, issues: [...new Set(issues)] }
}

function dropExtra(e: Extra): void {
  e.mesh.removeFromParent()
  // The places go; the geometry is the host's.
  if (e.mesh instanceof InstancedMesh) e.mesh.dispose()
}
function dropDressed(d: Dressed): void {
  disposeMaterial(d.material)
  if (d.path) disposeMaterial(d.path)
}
export function dropGraphDraw(g: GraphDraw | undefined): void {
  g?.extras.forEach(dropExtra)
  for (const d of g?.looks.values() ?? []) dropDressed(d)
}

// ── For those who need every copy ──────────────────────────────────────────

/** Points over the whole of a drawn thing, `most` at about: for its box on the canvas. */
export function eachPoint(root: Mesh, most: number, use: (p: Vector3) => void): void {
  const v = new Vector3(), m = new Matrix4()
  const over = (pos: ArrayLike<number> & { length: number }, world: Matrix4, step: number): void => {
    for (let i = 0; i + 2 < pos.length; i += 3 * step) use(v.set(pos[i], pos[i + 1], pos[i + 2]).applyMatrix4(world))
  }
  const own = root.geometry.getAttribute('position')
  over(own.array, root.matrixWorld, Math.max(1, Math.floor(own.count / most)))
  for (const c of root.children) {
    if (!(c as Mesh).isMesh) continue
    const pos = (c as Mesh).geometry.getAttribute('position'), many = c instanceof InstancedMesh ? c : null
    if (!many) {
      over(pos.array, c.matrixWorld, Math.max(1, Math.floor(pos.count / most)))
      continue
    }
    // Few copies: their points. Many: the corners of their boxes.
    const box = (c as Mesh).geometry.boundingBox ?? ((c as Mesh).geometry.computeBoundingBox(), (c as Mesh).geometry.boundingBox!)
    const corners = pos.count * many.count <= most * 2 ? pos.array : Float32Array.from({ length: 24 }, (_, i) => ((i / 3) >> (i % 3)) & 1 ? box.max.getComponent(i % 3) : box.min.getComponent(i % 3))
    const step = Math.max(1, Math.floor((many.count * corners.length) / 3 / (most * 4)))
    for (let i = 0; i < many.count; i += step) over(corners, m.fromArray(many.instanceMatrix.array, i * 16).premultiply(c.matrixWorld), 1)
  }
}

/** Whether the copies are only moved, turned and scaled: all a file can say of one. */
export function plainCopies(part: GeoPart): boolean {
  const e = part.copies
  for (let i = 0; e && i < e.length; i += 16) {
    const dot = (a: number, b: number): number => e[i + a] * e[i + b] + e[i + a + 1] * e[i + b + 1] + e[i + a + 2] * e[i + b + 2]
    const x = dot(0, 0), y = dot(4, 4), z = dot(8, 8), off = (a: number, b: number, l: number): boolean => Math.abs(dot(a, b)) > 2e-3 * Math.sqrt(l) + 1e-12
    if (off(0, 4, x * y) || off(0, 8, x * z) || off(4, 8, y * z)) return false
  }
  return true
}

/** The part with only some of its copies, spread over all of them, so that it has `most` triangles at about; `of`: how many times more it really has. */
export function fewer(part: GeoPart, most: number): { part: GeoPart; of: number } {
  const n = part.copies ? part.copies.length / 16 : 1, keep = Math.max(1, Math.min(n, Math.floor(most / Math.max(1, part.geometry.index!.count / 3))))
  if (!part.copies || keep >= n) return { part, of: 1 }
  const copies = new Float32Array(keep * 16), tints = part.tints && new Float32Array(keep * 3)
  for (let i = 0; i < keep; i++) {
    const k = Math.floor((i * n) / keep)
    copies.set(part.copies.subarray(k * 16, k * 16 + 16), i * 16)
    tints?.set(part.tints!.subarray(k * 3, k * 3 + 3), i * 3)
  }
  return { part: { ...part, copies, tints }, of: n / keep }
}

/** A part as meshes of their own, one for each copy (or one for all of them in one geometry), for what knows no copies. */
export function realized(part: GeoPart, most = 2_000_000): BufferGeometry {
  const src = part.geometry
  if (!part.copies) return src
  const n = part.copies.length / 16, pos = src.getAttribute('position'), nor = src.getAttribute('normal'), uv = src.getAttribute('uv'), col = src.getAttribute('color'), idx = src.index!.array
  if ((idx.length / 3) * n > most) throw new Error(`${Math.round((idx.length / 3) * n).toLocaleString('en')} triangles are too many to make of the copies: ${most.toLocaleString('en')} at most.`)
  const P = new Float32Array(n * pos.count * 3), N = new Float32Array(P.length), U = new Float32Array(n * pos.count * 2), C = col || part.tints ? new Float32Array(P.length) : null, I = new Uint32Array(n * idx.length)
  const m = new Matrix4(), v = new Vector3(), k = new Vector3(), nm = new Matrix4()
  for (let i = 0; i < n; i++) {
    m.fromArray(part.copies, i * 16)
    nm.copy(m).invert().transpose()
    for (let p = 0; p < pos.count; p++) {
      const at = (i * pos.count + p) * 3
      v.fromBufferAttribute(pos, p).applyMatrix4(m).toArray(P, at)
      k.fromBufferAttribute(nor, p).transformDirection(nm).toArray(N, at)
      if (C) for (let a = 0; a < 3; a++) C[at + a] = (col ? col.getComponent(p, a) : 1) * (part.tints ? part.tints[i * 3 + a] : 1)
    }
    U.set(uv.array as Float32Array, i * pos.count * 2)
    for (let t = 0; t < idx.length; t++) I[i * idx.length + t] = idx[t] + i * pos.count
  }
  const g = new BufferGeometry()
  g.setAttribute('position', new BufferAttribute(P, 3))
  g.setAttribute('normal', new BufferAttribute(N, 3))
  g.setAttribute('uv', new BufferAttribute(U, 2))
  if (C) g.setAttribute('color', new BufferAttribute(C, 3))
  g.setIndex(new BufferAttribute(I, 1))
  return g
}

export const partsUnder = (m: Object3D): Mesh[] => m.children.filter((c): c is Mesh => (c as Mesh).isMesh)
