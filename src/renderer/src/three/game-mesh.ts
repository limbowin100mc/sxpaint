// Game versions: a heavy model made light enough to play with, looking the
// same. The triangles of all its parts are cut to one budget (simplify-lod),
// each part gets a clean UV layout, and what the cut took away (the shape's
// fine relief, painted and per-point colours, roughness and metal) is read
// off the heavy surface into pictures. Skin weights and shape keys come
// along. The light part takes the place of the heavy one, so its animation,
// constraints and materials go on working; the heavy one stays, hidden.

import { Color, Matrix3, Matrix4, Vector3, type BufferGeometry, type MeshPhysicalMaterial, type Texture } from 'three'
import { barycentric, bakeMaps, coveredPoints, texelFrame, triangles, type BakeData } from './bake'
import { nativeHasEmbree, nativeRaycast } from '../engine/native'
import { newId } from '../engine/geom'
import { addData, getData } from './data-store'
import { raiseAgain } from './displace'
import { raisedOver, type RaisedShape } from './relief'
import { addMesh, getMesh, meshGeometry, meshTexturesReady, type MeshAsset } from './mesh-store'
import { hasModifiers } from './modifiers'
import { WEIGHT_STRIDE } from './rig'
import type { SceneLayer } from './scene-layer'
import { compactPoints, cutTo, lodChain, MANY_SHARE, pick, piecesOf, shareBudget, simplifierReady, sizeCare, weldSurface, type LodStep, type Pieces, type Surface } from './simplify-lod'
import { commitSceneEdit } from './state'
import { gridOf, triangleTiles } from './tiles'
import type { ObjectData } from './types'
import { paintableUvs, SHAPE_FIELDS } from './uv-tools'
import { unwrapSoon } from './uv-unwrap'

export interface GameSpec {
  /** Objects, groups or rigs. Default: everything shown on the layer. */
  objects?: string[]
  /** Triangles for all of them together. Default 60,000. */
  triangles?: number
  /** Largest picture, a side. Smaller parts get smaller ones. Default 2048. */
  texture?: number
  /** Read the lost detail into pictures. Default true. */
  bake?: boolean
  /** Extra truth per object id: 2 is twice as true to the original, with a larger picture. The head of a rig has 2 by itself. */
  detail?: Record<string, number>
  /** Keep the heavy objects, hidden. Default true. */
  keep?: boolean
}

export interface GamePart {
  id: string
  name: string
  from: number
  triangles: number
  /** How far the light surface is off the heavy one, canvas pixels. */
  off: number
  texture?: number
  baked?: string[]
  detailed?: string
}

export interface GameResult {
  triangles: { from: number; to: number }
  parts: GamePart[]
  notes: string[]
}

const DEFAULT_TRIANGLES = 60_000
const HEAD = /head|face|skull|eye|jaw/i
const HAND = /hand|finger|thumb|index|middle|ring|pinky|palm/i

interface Work {
  o: ObjectData
  /** True-size surface, and which drawn point each of its points is. */
  surface: Surface
  from: Uint32Array
  chain: LodStep[]
  /** From its true-size space to the world. */
  world: Matrix4
  material: MeshPhysicalMaterial
  /** With texture tiles that have pictures of their own: the material of each. */
  tiles?: MeshPhysicalMaterial[]
  high: BufferGeometry
  count: number
  keepUvs: boolean
  /** Its detail goes into pictures. Not for hair and the like, whose pieces are too thin to draw on. */
  bake: boolean
  pieces: Pieces
  care: number
  /** Raised detail: `high` has it, and the light version gets it from there. */
  shape?: RaisedShape
  weights?: Float32Array
}

export async function gameVersion(scene: SceneLayer, spec: GameSpec, progress: (share: number) => void = () => {}): Promise<GameResult> {
  const total = Math.round(spec.triangles ?? DEFAULT_TRIANGLES)
  if (!Number.isFinite(total) || total < 100) throw new Error('triangles must be 100 or more.')
  const maxSize = closestPower(spec.texture ?? 2048)
  const bake = spec.bake !== false
  if (bake && !(await nativeHasEmbree().catch(() => false))) throw new Error("Baking detail needs the native core's Embree, which isn't installed. bake: false only cuts the triangles.")
  const only = spec.objects?.length ? new Set(spec.objects) : undefined
  for (const id of only ?? []) if (!scene.hasNode(id)) throw new Error(`There is nothing called "${id}" on this 3D layer.`)
  await scene.shapesReady()
  const parts = scene.exportParts(only), made = parts.find((p) => p.piece)
  if (made) throw new Error(`"${made.object.name}" is made of copies or several materials by geometry nodes. Apply them first (it becomes one model), or export it as .glb, which keeps copies as copies.`)
  if (!parts.length) throw new Error('There is nothing shown to make a game version of.')
  await simplifierReady()
  await meshTexturesReady()

  const notes: string[] = []
  const works: Work[] = []
  for (const [n, p] of parts.entries()) {
    works.push({ ...prepare(scene, p.object, p.geometry, p.world, p.material as MeshPhysicalMaterial, bake, spec.detail?.[p.object.id], p.shape), shape: p.shape, weights: p.weights, tiles: p.tiles as MeshPhysicalMaterial[] | undefined })
    progress((0.3 * (n + 1)) / parts.length)
    await breathe()
  }
  const before = works.reduce((n, w) => n + w.chain[0].triangles, 0)
  const biggest = Math.max(...works.map((w) => w.pieces.size))
  const share = shareBudget(
    works.map((w) => w.chain), total,
    works.map((w) => w.care * sizeCare(w.pieces, biggest)),
    works.map((w) => (w.pieces.many && works.length > 1 ? MANY_SHARE : undefined))
  )

  const snapshot = scene.snapshot()
  try {
    const cuts = works.map((w, i) => cutTo(w.surface, w.chain, Math.max(4, share[i]), { uvs: w.keepUvs, colors: !w.bake }, w.pieces))
    if (bake && works.length > 1) await tuck(works, cuts)
    const areas = works.map((w, i) => (w.bake ? area(w.surface, cuts[i].indices) * w.care * w.care : 0))
    const largest = Math.max(...areas, 1e-9)
    const out: GamePart[] = []
    for (const [i, w] of works.entries()) {
      const S = Math.max(256, Math.min(maxSize, closestPower(maxSize * Math.sqrt(areas[i] / largest))))
      out.push(await lighten(scene, w, cuts[i], w.bake ? S : 0, spec.keep !== false, notes))
      progress(0.3 + (0.7 * (i + 1)) / works.length)
      await breathe()
    }
    await meshTexturesReady()
    const after = out.reduce((n, p) => n + p.triangles, 0)
    if (after > total * 1.2) notes.push(`${after.toLocaleString('en')} triangles is as light as these shapes go without losing pieces.`)
    commitSceneEdit(scene, 'Game version', snapshot)
    return { triangles: { from: before, to: after }, parts: out, notes }
  } catch (err) {
    scene.load(snapshot)
    throw err
  }
}

const breathe = (): Promise<void> => new Promise((done) => setTimeout(done, 0))

function closestPower(v: number): number {
  if (!Number.isFinite(v)) throw new Error('texture must be a number of pixels.')
  return Math.max(64, Math.min(4096, 2 ** Math.round(Math.log2(Math.max(1, v)))))
}

function prepare(scene: SceneLayer, o: ObjectData, geometry: BufferGeometry, world: Matrix4, material: MeshPhysicalMaterial, wantBake: boolean, care?: number, raised?: RaisedShape): Work {
  // With shape keys, the plain basis: the drawn points have the resting keys mixed in.
  const basis = o.shapeKeys?.length && o.mesh && !hasModifiers(o) ? meshGeometry(o.mesh) : null
  const high = basis ? (raised ? (raisedOver(raised, basis) ?? basis) : basis) : geometry
  const pos = high.getAttribute('position'), nor = high.getAttribute('normal'), uv = high.getAttribute('uv'), col = high.getAttribute('color')
  const n = pos.count
  const { w, h, d } = trueSize(o)
  const positions = new Float32Array(n * 3), normals = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    positions.set([pos.getX(i) * w, pos.getY(i) * h, pos.getZ(i) * d], i * 3)
    const x = nor.getX(i) / w, y = nor.getY(i) / h, z = nor.getZ(i) / d, l = Math.hypot(x, y, z) || 1
    normals.set([x / l, y / l, z / l], i * 3)
  }
  const index = high.index ? { indices: Uint32Array.from(high.index.array as ArrayLike<number>) } : {}
  let shape = weldSurface({ positions, normals, ...index })
  const pieces = piecesOf(shape.surface)
  const bake = wantBake && !pieces.many
  // Its own layout is worth keeping when pictures are drawn on it and no part of it is used twice.
  const pictures = !!(material.map || material.normalMap || material.roughnessMap || material.bumpMap)
  const keepUvs = !!uv && (bake ? pictures && paintableUvs(high) : pictures)
  const extra = {
    ...(uv && keepUvs ? { uvs: Float32Array.from({ length: n * 2 }, (_, k) => uv.getComponent(k >> 1, k & 1)) } : {}),
    ...(col && !bake ? { colors: Float32Array.from({ length: n * 3 }, (_, k) => col.getComponent((k / 3) | 0, k % 3)) } : {})
  }
  let held = pieces
  if (Object.keys(extra).length) {
    shape = weldSurface({ positions, normals, ...extra, ...index })
    held = piecesOf(shape.surface)
  }
  const { surface, from } = shape
  const chain = lodChain(surface, { uvs: keepUvs, colors: !bake }, held)
  const own = hangsOn(scene, o, HEAD) ? 2 : hangsOn(scene, o, HAND) ? 1.5 : 1
  const place = world.clone().multiply(new Matrix4().makeScale(1 / w, 1 / h, 1 / d))
  return { o, surface, from, chain, world: place, material, high, count: n, keepUvs, bake, pieces: held, care: Math.max(0.1, care ?? own) }
}

/** Whether a part mostly hangs on bones of this kind. */
function hangsOn(scene: SceneLayer, o: ObjectData, kind: RegExp): boolean {
  const w = o.skin && getData(o.skin.weights)
  if (!o.skin || !w) return false
  const head = o.skin.bones.map((b) => kind.test(scene.getBone(b)?.bone.name ?? ''))
  let on = 0, all = 0
  for (let i = 0; i < w.length; i += WEIGHT_STRIDE * 16) for (let j = 0; j < 4; j++) {
    all += w[i + 4 + j]
    if (head[w[i + j] | 0]) on += w[i + 4 + j]
  }
  return all > 0 && on / all > 0.6
}

function trueSize(o: ObjectData): { w: number; h: number; d: number } {
  return { w: Math.max(0.5, o.size.w), h: Math.max(0.5, o.size.h), d: Math.max(0.5, o.size.d) }
}

function area(s: Surface, idx: Uint32Array): number {
  const a = new Vector3(), b = new Vector3(), c = new Vector3()
  let sum = 0
  for (let i = 0; i < idx.length; i += 3) {
    a.fromArray(s.positions, idx[i] * 3)
    b.fromArray(s.positions, idx[i + 1] * 3).sub(a)
    c.fromArray(s.positions, idx[i + 2] * 3).sub(a)
    sum += b.cross(c).length() / 2
  }
  return sum
}

/** Another part this thin or thinner over a point is a layer (cloth), not a neighbour, as a share of the model. */
const LAYER = 0.02

/**
 * Where one part lies just under another (a shirt under a jacket's hem), both
 * being a little off lets the one below show through. Points of a light part
 * that had a thin layer close over them move in by as much as the two may be off.
 */
async function tuck(works: Work[], cuts: LodStep[]): Promise<void> {
  const offs: number[] = []
  const all: { positions: Float32Array; indices: Uint32Array }[] = works.map((w) => {
    const p = new Float32Array(w.surface.positions.length), v = new Vector3()
    for (let i = 0; i < p.length; i += 3) v.fromArray(w.surface.positions, i).applyMatrix4(w.world).toArray(p, i)
    return { positions: p, indices: w.surface.indices }
  })
  const positions = new Float32Array(all.reduce((n, a) => n + a.positions.length, 0))
  const indices = new Uint32Array(all.reduce((n, a) => n + a.indices.length, 0))
  let pv = 0, pi = 0
  for (const a of all) {
    offs.push(pi / 3)
    positions.set(a.positions, pv * 3)
    for (let i = 0; i < a.indices.length; i++) indices[pi + i] = a.indices[i] + pv
    pv += a.positions.length / 3
    pi += a.indices.length
  }
  const partOf = (f: number): number => {
    let k = offs.length - 1
    while (offs[k] > f) k--
    return k
  }
  let lo = Infinity, hi = -Infinity
  for (let i = 1; i < positions.length; i += 3) {
    lo = Math.min(lo, positions[i])
    hi = Math.max(hi, positions[i])
  }
  const layer = (hi - lo) * LAYER
  const key = `game-tuck|${works.map((w) => `${w.o.id}:${w.o.mesh ?? ''}`).join(',')}|${indices.length}|${Date.now()}`
  const mesh = (): { positions: Float32Array; indices: Uint32Array } => ({ positions, indices })
  const v = new Vector3(), n = new Vector3()
  for (const [k, w] of works.entries()) {
    if (w.pieces.many) continue
    const points = compactPoints(cuts[k].indices, w.surface.positions.length / 3).from
    const nm = new Matrix3().getNormalMatrix(w.world)
    const size = w.world.getMaxScaleOnAxis() || 1
    const rays = new Float32Array(points.length * 6)
    points.forEach((p, i) => {
      v.fromArray(w.surface.positions, p * 3).applyMatrix4(w.world).toArray(rays, i * 6)
      n.fromArray(w.surface.normals, p * 3).applyMatrix3(nm).normalize().toArray(rays, i * 6 + 3)
      for (let c = 0; c < 3; c++) rays[i * 6 + c] += rays[i * 6 + 3 + c] * layer * 1e-3
    })
    const first = await nativeRaycast(key, mesh, rays, { far: layer * 0.6 })
    // Through the layer and out again close by, or it is only something standing near.
    const on = Float32Array.from(rays)
    for (let i = 0; i < points.length; i++) for (let c = 0; c < 3; c++) on[i * 6 + c] += rays[i * 6 + 3 + c] * (Math.max(0, first.t[i]) + layer * 2e-3)
    const second = await nativeRaycast(key, mesh, on, { far: layer })
    let moved: Float32Array | undefined
    points.forEach((p, i) => {
      if (first.triangle[i] < 0 || first.t[i] < 0) return
      const over = partOf(first.triangle[i])
      if (over === k || works[over].pieces.many || second.triangle[i] < 0 || partOf(second.triangle[i]) !== over) return
      const by = Math.min(layer * 0.25, (cuts[k].error * size + cuts[over].error * (works[over].world.getMaxScaleOnAxis() || 1)) * 0.75) / size
      moved ??= Float32Array.from(cuts[k].positions ?? w.surface.positions)
      for (let c = 0; c < 3; c++) moved[p * 3 + c] -= w.surface.normals[p * 3 + c] * by
    })
    if (moved) cuts[k] = { ...cuts[k], positions: moved }
  }
}

/** Puts the light surface in the object's place. */
async function lighten(scene: SceneLayer, w: Work, cut: LodStep, S: number, keep: boolean, notes: string[]): Promise<GamePart> {
  const { o } = w
  const size = trueSize(o)
  const thin = compactPoints(cut.indices, w.surface.positions.length / 3)
  let indices = thin.indices
  // Every light point is one of the drawn ones: `points` says which.
  let points = Uint32Array.from(thin.from, (v) => w.from[v])
  let positions = pick(cut.positions ?? w.surface.positions, 3, thin.from), normals = pick(w.surface.normals, 3, thin.from)
  let uvs = w.surface.uvs ? pick(w.surface.uvs, 2, thin.from) : undefined
  if (S && !w.keepUvs) {
    const u = await unwrapSoon({ positions, normals, indices }, { resolution: S })
    positions = u.positions
    indices = u.indices
    uvs = u.uvs
    normals = u.normals!
    points = Uint32Array.from(u.source, (v) => points[v])
  }
  const unit = (p: Float32Array, nrm: Float32Array): { positions: Float32Array; normals: Float32Array } => {
    const P = new Float32Array(p.length), N = new Float32Array(p.length)
    for (let i = 0; i < p.length; i += 3) {
      P.set([p[i] / size.w, p[i + 1] / size.h, p[i + 2] / size.d], i)
      const x = nrm[i] * size.w, y = nrm[i + 1] * size.h, z = nrm[i + 2] * size.d, l = Math.hypot(x, y, z) || 1
      N.set([x / l, y / l, z / l], i)
    }
    return { positions: P, normals: N }
  }
  const old = o.mesh ? getMesh(o.mesh) : undefined
  const asset: MeshAsset = { ...unit(positions, normals), indices, ...(uvs ? { uvs } : {}) }
  if (w.surface.colors) asset.colors = pick(w.surface.colors, 3, thin.from)
  if (w.keepUvs && old) for (const k of ['map', 'normalMap', 'normalScale', 'ormMap', 'occlusion', 'tiles', 'tileMaps'] as const) if (old[k] !== undefined) (asset as unknown as Record<string, unknown>)[k] = old[k]

  const patch: Partial<ObjectData> = { shape: 'mesh', multires: undefined }
  for (const f of SHAPE_FIELDS) if (o[f] !== undefined) (patch as Record<string, unknown>)[f] = undefined
  let baked: string[] | undefined
  if (S) {
    const id = addMesh(asset)
    const d = bakeMaps(`game|${id}`, meshGeometry(id), size, S)
    const res = await readDetail(d, w, size, Math.min(d.extent * 0.1, Math.max(d.extent * 0.002, cut.error * 3)))
    asset.normalMap = picture(res.normal, S)
    asset.normalScale = undefined
    baked = ['normal']
    const factors: Partial<NonNullable<ObjectData['material']>> = {}
    if (res.color) {
      asset.map = picture(res.color, S)
      baked.push('colour')
      if (w.material.map) patch.color = '#ffffff'
    }
    if (res.orm) {
      asset.ormMap = picture(res.orm, S)
      asset.occlusion = undefined
      Object.assign(factors, { roughness: 1, metalness: 1 })
      baked.push('roughness and metal')
    }
    const m = o.material
    if (m || res.orm) patch.material = { ...(m ?? {}), ...factors, textures: undefined, nodes: undefined, displacement: undefined }
    if (m?.nodes) notes.push(`"${o.name}": its material graph went into the pictures as far as they reach; relief from it is left out.`)
    else if (w.material.bumpMap) notes.push(`"${o.name}": the fine surface pattern (weave, grain) is left out of the normal picture.`)
    for (const f of ['gradient', 'pattern', 'surface'] as const) if (o[f] !== undefined) patch[f] = undefined
    if (o.paint) patch.paint = undefined
    if (res.found < 0.9) notes.push(`"${o.name}": ${Math.round((1 - res.found) * 100)}% of its picture found no detail to read and took it from next to it.`)
  }

  // The light shape has its raised detail in it: raising it once more would double it.
  if (o.material?.displacement) patch.material = { ...(patch.material ?? o.material), displacement: undefined }

  if (o.shapeKeys?.length && old && !hasModifiers(o)) {
    const recipe = w.shape?.recipe
    patch.shapeKeys = o.shapeKeys.map((k) => {
      const plain = getMesh(k.mesh)
      const m = plain && recipe ? raiseAgain(recipe, w.shape!.index, plain.positions, plain.normals) : null
      const whole = m ? { positions: m.position, normals: m.normal } : plain
      return whole && whole.positions.length === w.count * 3 ? { ...k, mesh: addMesh({ positions: pick(whole.positions, 3, points), normals: pick(whole.normals, 3, points), indices }) } : k
    })
  }
  if (o.skin) {
    const from = w.weights ?? getData(o.skin.weights)
    if (from?.length === w.count * WEIGHT_STRIDE) patch.skin = { ...o.skin, weights: addData(pick(from, WEIGHT_STRIDE, points)), count: points.length }
    else notes.push(`"${o.name}" had weights that no longer fit it; bind it to the rig again.`)
  }
  patch.mesh = addMesh(asset)

  let detailed: string | undefined
  if (keep) {
    detailed = newId('o')
    scene.addObject({ ...structuredClone(o), id: detailed, name: `${o.name} (detailed)`, visible: false })
  }
  scene.updateObject(o.id, patch)
  return { id: o.id, name: o.name, from: w.chain[0].triangles, triangles: indices.length / 3, off: Math.round(cut.error * 1000) / 1000, ...(S ? { texture: S, baked } : {}), ...(detailed ? { detailed } : {}) }
}

interface Detail {
  normal: Uint8ClampedArray<ArrayBuffer>
  color?: Uint8ClampedArray<ArrayBuffer>
  orm?: Uint8ClampedArray<ArrayBuffer>
  /** Share of texels that found the heavy surface. */
  found: number
}

/**
 * For every texel of the light surface, the heavy surface nearest along its
 * normal, out or in, facing the same way: its shading normal (with its own
 * normal picture), colour, roughness and metal there.
 */
async function readDetail(d: BakeData, w: Work, size: { w: number; h: number; d: number }, reach: number): Promise<Detail> {
  const S = d.size
  const tri = triangles(w.high, matrixOf(size))
  const { at, points, normals } = await coveredPoints(d)
  const back = reach * 1e-3
  const rays = (dir: 1 | -1): Float32Array => {
    const r = new Float32Array(at.length * 6)
    for (let k = 0; k < at.length * 3; k += 3) for (let c = 0; c < 3; c++) {
      r[k * 2 + c] = points[k + c] - normals[k + c] * back * dir
      r[k * 2 + 3 + c] = normals[k + c] * dir
    }
    return r
  }
  const key = `game-high|${w.o.mesh ?? w.o.id}|${w.shape?.key ?? ''}|${size.w}x${size.h}x${size.d}|${tri.indices.length}`
  const outRays = rays(1), inRays = rays(-1)
  const out = await nativeRaycast(key, () => tri, outRays, { far: reach })
  const inn = await nativeRaycast(key, () => tri, inRays, { far: reach })

  const nor = w.high.getAttribute('normal'), uv = w.high.getAttribute('uv'), col = w.high.getAttribute('color')
  // Over texture tiles, each triangle reads its own tile's pictures (no sharper than the new one can show).
  const grid = w.tiles && uv ? gridOf(w.o) : 1
  const tileOf = grid > 1 ? triangleTiles(uv!, w.high.index, grid) : null
  const read = (which: 'map' | 'roughnessMap' | 'metalnessMap' | 'normalMap'): ((u: number, v: number, f: number) => number[]) | null => {
    if (!uv) return null
    if (!tileOf) return w.material[which] ? sampler(w.material[which]!) : null
    const all = w.tiles!.map((m) => (m[which] ? sampler(m[which]!, closestPower(4096 / grid)) : null))
    return all.some(Boolean) ? (u, v, f) => all[tileOf[f]]?.(u, v) ?? (which === 'normalMap' ? [0.5, 0.5, 1] : [1, 1, 1]) : null
  }
  const map = read('map')
  const rough = read('roughnessMap')
  const metal = w.material.metalnessMap === w.material.roughnessMap ? rough : read('metalnessMap')
  const bend = read('normalMap')
  const tinted = !!w.material.map
  const color = map || (col && w.material.vertexColors) ? new Uint8ClampedArray(S * S * 4) : undefined
  const orm = rough || metal ? new Uint8ClampedArray(S * S * 4) : undefined
  const normal = new Uint8ClampedArray(S * S * 4)
  for (let i = 0; i < S * S; i++) normal.set([128, 128, 255, 255], i * 4)

  const found = new Uint8Array(S * S)
  const facing = (f: number, k: number): boolean => {
    const a = tri.indices[f * 3], b = tri.indices[f * 3 + 1], c = tri.indices[f * 3 + 2]
    const x = nor.getX(a) + nor.getX(b) + nor.getX(c), y = nor.getY(a) + nor.getY(b) + nor.getY(c), z = nor.getZ(a) + nor.getZ(b) + nor.getZ(c)
    return x / size.w * normals[k * 3] + y / size.h * normals[k * 3 + 1] + z / size.d * normals[k * 3 + 2] > 0
  }
  let hits = 0, last = performance.now()
  const tint = w.material.color
  const c3 = new Color()
  for (let k = 0; k < at.length; k++) {
    const i = at[k]
    if ((k & 0x3fff) === 0 && performance.now() - last > 50) {
      await breathe()
      last = performance.now()
    }
    const a = out.triangle[k] >= 0 && out.t[k] >= 0 && facing(out.triangle[k], k) ? out.t[k] : Infinity
    const b = inn.triangle[k] >= 0 && inn.t[k] >= 0 && facing(inn.triangle[k], k) ? inn.t[k] : Infinity
    if (a === Infinity && b === Infinity) continue
    hits++
    found[i] = 1
    const near = a <= b ? out : inn, ray = a <= b ? outRays : inRays
    const f = near.triangle[k], t = near.t[k]
    const ia = tri.indices[f * 3], ib = tri.indices[f * 3 + 1], ic = tri.indices[f * 3 + 2]
    const q = [ray[k * 6] + ray[k * 6 + 3] * t, ray[k * 6 + 1] + ray[k * 6 + 4] * t, ray[k * 6 + 2] + ray[k * 6 + 5] * t]
    const m = barycentric(tri.positions, ia, ib, ic, q)
    const mix = (g: (v: number) => number): number => g(ia) * m[0] + g(ib) * m[1] + g(ic) * m[2]
    let hx = mix((v) => nor.getX(v)) / size.w, hy = mix((v) => nor.getY(v)) / size.h, hz = mix((v) => nor.getZ(v)) / size.d
    let l = Math.hypot(hx, hy, hz) || 1
    hx /= l; hy /= l; hz /= l
    const u = uv ? mix((v) => uv.getX(v)) : 0, v = uv ? mix((x) => uv.getY(x)) : 0
    if (bend) {
      const e = highFrame(tri, uv!, ia, ib, ic, hx, hy, hz)
      if (e) {
        const s = bend(u, v, f), n = w.material.normalScale
        const x = (s[0] * 2 - 1) * n.x, y = (s[1] * 2 - 1) * n.y, z = s[2] * 2 - 1
        ;[hx, hy, hz] = [e[0] * x + e[3] * y + hx * z, e[1] * x + e[4] * y + hy * z, e[2] * x + e[5] * y + hz * z]
        l = Math.hypot(hx, hy, hz) || 1
        hx /= l; hy /= l; hz /= l
      }
    }
    const fr = texelFrame(d, i)
    if (fr) {
      const ex = hx * fr[0] + hy * fr[1] + hz * fr[2], ey = hx * fr[3] + hy * fr[4] + hz * fr[5], ez = Math.max(0.02, hx * fr[6] + hy * fr[7] + hz * fr[8])
      l = Math.hypot(ex, ey, ez) || 1
      normal[i * 4] = Math.round((ex / l) * 127.5 + 127.5)
      normal[i * 4 + 1] = Math.round((ey / l) * 127.5 + 127.5)
      normal[i * 4 + 2] = Math.round((ez / l) * 127.5 + 127.5)
    }
    if (color) {
      const p = map ? map(u, v, f) : [1, 1, 1]
      c3.setRGB(p[0], p[1], p[2])
      if (map && w.material.map!.colorSpace === 'srgb') c3.convertSRGBToLinear()
      // The material's own tint joins a picture (which then holds the whole colour); points' colours stay under it.
      if (tinted) c3.multiply(tint)
      if (col && w.material.vertexColors) {
        c3.r *= mix((x) => col.getX(x))
        c3.g *= mix((x) => col.getY(x))
        c3.b *= mix((x) => col.getZ(x))
      }
      c3.convertLinearToSRGB()
      color.set([c3.r * 255, c3.g * 255, c3.b * 255, 255], i * 4)
    }
    if (orm) orm.set([255, (rough ? rough(u, v, f)[1] : 1) * w.material.roughness * 255, (metal ? metal(u, v, f)[2] : 1) * w.material.metalness * 255, 255], i * 4)
  }
  // Texels that found nothing take the nearest that did, and so does the ground between the islands.
  const maps = [normal, color, orm].filter((x): x is Uint8ClampedArray<ArrayBuffer> => !!x)
  let left: number[] = []
  for (const i of at) if (!found[i]) left.push(i)
  while (left.length) {
    const next: number[] = [], got: number[] = []
    for (const i of left) {
      const x = i % S, y = (i / S) | 0
      const j = [x > 0 ? i - 1 : -1, x < S - 1 ? i + 1 : -1, y > 0 ? i - S : -1, y < S - 1 ? i + S : -1].find((n) => n >= 0 && found[n] === 1)
      if (j === undefined) next.push(i)
      else {
        for (const p of maps) p.copyWithin(i * 4, j * 4, j * 4 + 4)
        got.push(i)
      }
    }
    if (!got.length) break
    for (const i of got) found[i] = 1
    left = next
  }
  for (let i = 0; i < S * S; i++) {
    const j = d.fillFrom[i]
    if (j >= 0 && !d.covered[i]) for (const p of maps) p.copyWithin(i * 4, j * 4, j * 4 + 4)
  }
  for (const p of [color, orm]) if (p) for (let i = 3; i < p.length; i += 4) p[i] = 255
  return { normal, color, orm, found: at.length ? hits / at.length : 1 }
}

function matrixOf(size: { w: number; h: number; d: number }): Parameters<typeof triangles>[1] {
  return new Matrix4().makeScale(size.w, size.h, size.d)
}

/** How a heavy triangle's texture coordinates run over it: the directions of u and v, square to the normal. */
function highFrame(t: { positions: Float32Array }, uv: { getX(i: number): number; getY(i: number): number }, a: number, b: number, c: number, nx: number, ny: number, nz: number): number[] | null {
  const p = t.positions
  const u1 = uv.getX(b) - uv.getX(a), v1 = uv.getY(b) - uv.getY(a), u2 = uv.getX(c) - uv.getX(a), v2 = uv.getY(c) - uv.getY(a)
  const det = u1 * v2 - u2 * v1
  if (Math.abs(det) < 1e-14) return null
  const out: number[] = []
  for (const [k1, k2] of [[v2 / det, -v1 / det], [-u2 / det, u1 / det]]) {
    let x = 0, y = 0, z = 0
    x = (p[b * 3] - p[a * 3]) * k1 + (p[c * 3] - p[a * 3]) * k2
    y = (p[b * 3 + 1] - p[a * 3 + 1]) * k1 + (p[c * 3 + 1] - p[a * 3 + 1]) * k2
    z = (p[b * 3 + 2] - p[a * 3 + 2]) * k1 + (p[c * 3 + 2] - p[a * 3 + 2]) * k2
    const n = x * nx + y * ny + z * nz
    x -= nx * n; y -= ny * n; z -= nz * n
    const l = Math.hypot(x, y, z)
    if (l < 1e-12) return null
    out.push(x / l, y / l, z / l)
  }
  return out
}

/** Reads a texture's picture at texture coordinates, blended between pixels, repeating. */
function sampler(t: Texture, most = Infinity): ((u: number, v: number) => number[]) | null {
  const img = t.image as (CanvasImageSource & { width: number; height: number }) | undefined
  if (!img?.width) return null
  const c = document.createElement('canvas')
  const k = Math.min(1, most / Math.max(img.width, img.height))
  c.width = Math.round(img.width * k)
  c.height = Math.round(img.height * k)
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, 0, 0, c.width, c.height)
  const W = c.width, H = c.height, px = ctx.getImageData(0, 0, W, H).data
  t.updateMatrix()
  const e = t.matrix.elements
  const wrap = (i: number, n: number): number => ((i % n) + n) % n
  return (u0, v0) => {
    const u = e[0] * u0 + e[3] * v0 + e[6], v = e[1] * u0 + e[4] * v0 + e[7]
    const x = u * W - 0.5, y = (t.flipY ? 1 - v : v) * H - 0.5
    const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi
    const out = [0, 0, 0]
    for (let k = 0; k < 4; k++) {
      const wgt = (k & 1 ? fx : 1 - fx) * (k & 2 ? fy : 1 - fy)
      const j = (wrap(yi + (k >> 1), H) * W + wrap(xi + (k & 1), W)) * 4
      for (let n = 0; n < 3; n++) out[n] += (px[j + n] / 255) * wgt
    }
    return out
  }
}

function picture(px: Uint8ClampedArray<ArrayBuffer>, S: number): string {
  const c = document.createElement('canvas')
  c.width = c.height = S
  c.getContext('2d')!.putImageData(new ImageData(px, S, S), 0, 0)
  return c.toDataURL('image/png')
}
