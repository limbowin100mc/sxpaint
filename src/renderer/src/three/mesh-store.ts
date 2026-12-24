// Imported geometry. A model's parts become ordinary objects with shape
// 'mesh'; each one names its triangles here by a content hash, so duplicates
// share them and undo snapshots (plain JSON of the objects) stay small. A
// saved scene carries the meshes its objects use (SceneData.meshes).
//
// Each mesh is stored fitted to a unit box around the origin, like every
// other shape's geometry, and the object's size scales it back out.

import { BufferAttribute, BufferGeometry, NoColorSpace, RepeatWrapping, SRGBColorSpace, Texture, TextureLoader } from 'three'
import type { PolyMesh } from './poly'

export interface MeshAsset {
  positions: Float32Array
  normals: Float32Array
  uvs?: Float32Array
  /** Per-vertex colours, linear RGB. */
  colors?: Float32Array
  indices?: Uint32Array
  /** The base colour picture the model came with, as a data URL. */
  map?: string
  /** Its tangent-space normal map (data URL) and strength. */
  normalMap?: string
  normalScale?: [number, number]
  /** Its roughness (green) and metal (blue) picture, glTF style. */
  ormMap?: string
  /** The ormMap's red channel holds baked ambient occlusion. */
  occlusion?: boolean
  /** The layout is spread over this many texture tiles (4, 9 or 16; see tiles.ts). Unset: an ordinary layout. */
  tiles?: number
  /** With tiles, the pictures of each, in tile order, instead of `map`, `normalMap` and `ormMap`. */
  tileMaps?: Partial<Record<MeshPicture, string>>[]
  /**
   * The faces it was drawn from, for edit mode and sculpting: positions in the
   * same unit frame as `positions`. The drawn arrays are made from it.
   */
  poly?: PolyMesh
}

/** The pictures a mesh can carry. */
export type MeshPicture = 'map' | 'normalMap' | 'ormMap'
const PICTURES: MeshPicture[] = ['map', 'normalMap', 'ormMap']

/** A mesh as saved in a scene: arrays as base64. */
export interface SavedMesh {
  p: string
  n: string
  uv?: string
  c?: string
  i?: string
  map?: string
  nm?: string
  ns?: [number, number]
  orm?: string
  ao?: 1
  /** Texture tiles and their pictures. */
  tl?: number
  tm?: Partial<Record<MeshPicture, string>>[]
  /** The polygon faces: positions, corner counts, vertex ids, corner uvs, mask, smooth angle. */
  pp?: string
  pc?: string
  pv?: string
  puv?: string
  pm?: string
  ps?: number
  /** Creased edges (vertex pairs) and their weights; kept shading normals per corner. */
  pe?: string
  pw?: string
  pn?: string
}

const store = new Map<string, MeshAsset>()
const geometries = new Map<string, BufferGeometry>()
const textures = new Map<string, Texture>()
const textureListeners = new Set<() => void>()

/** Calls `fn` whenever a mesh's picture finishes loading, so layers can draw it. */
export function onMeshTexture(fn: () => void): () => void {
  textureListeners.add(fn)
  return () => textureListeners.delete(fn)
}

function hashBytes(h: number, bytes: Uint8Array): number {
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619)
  return h >>> 0
}

function bytesOf(a: ArrayBufferView): Uint8Array {
  return new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
}

/** Stores a mesh and returns its id. The same triangles always get the same id. */
export function addMesh(m: MeshAsset): string {
  let h = 2166136261
  for (const part of [m.positions, m.normals, m.uvs, m.colors, m.indices]) {
    h = Math.imul(h ^ (part ? part.length : 0x5bd1e995), 16777619)
    if (part) h = hashBytes(h, bytesOf(part))
  }
  for (const pic of [m.map, m.normalMap, m.ormMap]) {
    h = Math.imul(h ^ (pic ? pic.length : 0x27d4eb2d), 16777619)
    if (pic) for (let i = 0; i < pic.length; i += 7) h = Math.imul(h ^ pic.charCodeAt(i), 16777619)
  }
  if (m.occlusion) h = Math.imul(h ^ 0x3c6ef372, 16777619)
  if (m.tiles) h = Math.imul(h ^ (0x51ed270b + m.tiles), 16777619)
  for (const [tile, maps] of (m.tileMaps ?? []).entries()) for (const which of PICTURES) {
    const pic = maps[which]
    if (!pic) continue
    h = Math.imul(h ^ pic.length ^ ((tile * 3 + PICTURES.indexOf(which) + 1) << 24), 16777619)
    for (let i = 0; i < pic.length; i += 7) h = Math.imul(h ^ pic.charCodeAt(i), 16777619)
  }
  if (m.poly) {
    for (const part of [m.poly.pos, m.poly.counts, m.poly.verts, m.poly.uv, m.poly.mask, ...(m.poly.crease ? [m.poly.crease.e, m.poly.crease.w] : [])]) {
      h = Math.imul(h ^ (part ? part.length : 0x165667b1), 16777619)
      if (part) h = hashBytes(h, bytesOf(part))
    }
    h = Math.imul(h ^ Math.round((m.poly.smooth ?? 30) * 10), 16777619)
  }
  if (m.normalScale) h = Math.imul(h ^ Math.round(m.normalScale[0] * 1000) ^ (Math.round(m.normalScale[1] * 1000) << 12), 16777619)
  const id = `m${(h >>> 0).toString(36)}${(m.positions.length / 3).toString(36)}`
  if (!store.has(id)) store.set(id, m)
  return id
}

/** Forgets a mesh nothing uses: the steps of a slider being dragged, which would pile up otherwise. */
export function dropMesh(id: string): void {
  store.delete(id)
  geometries.get(id)?.dispose()
  geometries.delete(id)
}

export function hasMesh(id: string | undefined): boolean {
  return !!id && store.has(id)
}

export function getMesh(id: string): MeshAsset | undefined {
  return store.get(id)
}

/** Vertex and triangle counts and the pictures it carries, for answers and the panel. */
export function meshStats(id: string): { vertices: number; triangles: number; pictures?: string[]; faces?: number; quads?: number } | null {
  const m = store.get(id)
  if (!m) return null
  const vertices = m.positions.length / 3
  const has = (which: MeshPicture): boolean => !!m[which] || !!m.tileMaps?.some((t) => t[which])
  const pictures = [has('map') && 'color', has('normalMap') && 'normal', has('ormMap') && 'roughness-metal', m.occlusion && 'occlusion'].filter((p): p is string => !!p)
  return {
    vertices, triangles: (m.indices ? m.indices.length : vertices) / 3, ...(pictures.length ? { pictures } : {}),
    ...(m.poly ? { faces: m.poly.counts.length, quads: m.poly.counts.reduce((n, c) => n + (c === 4 ? 1 : 0), 0) } : {})
  }
}

/** The mesh's geometry, shared between every object that uses it. A missing mesh is a small cube. */
export function meshGeometry(id: string | undefined): BufferGeometry {
  const known = id ? geometries.get(id) : undefined
  if (known) return known
  const m = id ? store.get(id) : undefined
  const g = new BufferGeometry()
  if (!m) {
    // A file that lost its mesh data still opens: the object shows as a box.
    const box = [-0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5, 0.5, -0.5, 0.5, 0.5, -0.5, -0.5, -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5, -0.5, -0.5]
    g.setAttribute('position', new BufferAttribute(new Float32Array(box), 3))
    g.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 3, 2, 6, 3, 6, 5, 0, 4, 7, 0, 7, 1, 1, 7, 6, 1, 6, 2, 0, 3, 5, 0, 5, 4])
    g.computeVertexNormals()
    g.userData.shared = true
    return g
  }
  g.setAttribute('position', new BufferAttribute(m.positions, 3))
  g.setAttribute('normal', new BufferAttribute(m.normals, 3))
  if (m.uvs) g.setAttribute('uv', new BufferAttribute(m.uvs, 2))
  if (m.colors) g.setAttribute('color', new BufferAttribute(m.colors, 3))
  if (m.indices) g.setIndex(new BufferAttribute(m.indices, 1))
  g.computeBoundingBox()
  g.computeBoundingSphere()
  g.userData.shared = true
  geometries.set(id!, g)
  return g
}

/** Whether each tile of the mesh has pictures of its own. */
export const hasTileMaps = (id: string | undefined): boolean => !!id && !!store.get(id)?.tileMaps?.length

/** One of the pictures the mesh came with (its colour picture by default), or null. `tile`: that tile's, on a mesh with texture tiles. */
export function meshTexture(id: string | undefined, which: MeshPicture = 'map', tile = 0): Texture | null {
  if (!id) return null
  const m = store.get(id)
  const url = m?.tileMaps ? m.tileMaps[tile]?.[which] : m?.[which]
  const key = m?.tileMaps ? `${id}|${which}|${tile}` : `${id}|${which}`
  const known = textures.get(key)
  if (known) return known
  if (!url) return null
  let settled = (): void => undefined
  const wait = new Promise<void>((ok) => (settled = ok))
  loading.add(wait)
  const over = (): void => {
    loading.delete(wait)
    settled()
  }
  const t = new TextureLoader().load(url, () => {
    for (const fn of textureListeners) fn()
    over()
  }, undefined, over)
  // Only the colour picture is a colour; the others hold numbers.
  t.colorSpace = which === 'map' ? SRGBColorSpace : NoColorSpace
  t.flipY = false
  // Sharp on surfaces seen at a slant (mipmaps are on by default).
  t.anisotropy = 8
  // A layout that runs past 1 repeats the picture, as in other 3D programs and in the path tracer. (With
  // tiles, each tile's material draws only its own square.)
  t.wrapS = t.wrapT = RepeatWrapping
  t.userData.shared = true
  textures.set(key, t)
  return t
}

/** Mesh pictures on their way: a texture has no image at all until it is in, so it can't be asked. */
const loading = new Set<Promise<void>>()

/** Waits until every mesh picture has loaded, so a render never misses one. */
export async function meshTexturesReady(): Promise<void> {
  while (loading.size) await Promise.all(loading)
}

export function b64(a: ArrayBufferView): string {
  const bytes = bytesOf(a)
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

export function unb64(s: string): ArrayBuffer {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

/** The meshes `ids` name, ready to save. Unknown ids are left out. */
export function saveMeshes(ids: Iterable<string>): Record<string, SavedMesh> {
  const out: Record<string, SavedMesh> = {}
  for (const id of ids) {
    const m = store.get(id)
    if (!m || out[id]) continue
    out[id] = {
      p: b64(m.positions),
      n: b64(m.normals),
      ...(m.uvs ? { uv: b64(m.uvs) } : {}),
      ...(m.colors ? { c: b64(m.colors) } : {}),
      ...(m.indices ? { i: b64(m.indices) } : {}),
      ...(m.map ? { map: m.map } : {}),
      ...(m.normalMap ? { nm: m.normalMap, ...(m.normalScale ? { ns: m.normalScale } : {}) } : {}),
      ...(m.ormMap ? { orm: m.ormMap, ...(m.occlusion ? { ao: 1 as const } : {}) } : {}),
      ...(m.tiles ? { tl: m.tiles } : {}),
      ...(m.tileMaps ? { tm: m.tileMaps, ...(m.occlusion ? { ao: 1 as const } : {}) } : {}),
      ...(m.poly
        ? {
            pp: b64(m.poly.pos), pc: b64(m.poly.counts), pv: b64(m.poly.verts),
            ...(m.poly.uv ? { puv: b64(m.poly.uv) } : {}), ...(m.poly.mask ? { pm: b64(m.poly.mask) } : {}),
            ...(m.poly.smooth !== undefined ? { ps: m.poly.smooth } : {}),
            ...(m.poly.crease ? { pe: b64(m.poly.crease.e), pw: b64(m.poly.crease.w) } : {}),
            ...(m.poly.nrm ? { pn: b64(m.poly.nrm) } : {})
          }
        : {})
    }
  }
  return out
}

/** The saved polygon faces, if they are there and hang together. */
function loadPoly(raw: SavedMesh): { poly: PolyMesh } | null {
  if (typeof raw.pp !== 'string' || typeof raw.pc !== 'string' || typeof raw.pv !== 'string') return null
  try {
    const pos = new Float32Array(unb64(raw.pp))
    const counts = new Uint32Array(unb64(raw.pc))
    const verts = new Uint32Array(unb64(raw.pv))
    const nv = pos.length / 3
    let total = 0
    for (const c of counts) total += c
    if (pos.length % 3 || total !== verts.length || verts.some((v) => v >= nv)) return null
    const uv = typeof raw.puv === 'string' ? new Float32Array(unb64(raw.puv)) : undefined
    const mask = typeof raw.pm === 'string' ? new Float32Array(unb64(raw.pm)) : undefined
    const e = typeof raw.pe === 'string' ? new Uint32Array(unb64(raw.pe)) : undefined
    const w = typeof raw.pw === 'string' ? new Float32Array(unb64(raw.pw)) : undefined
    const nrm = typeof raw.pn === 'string' ? new Float32Array(unb64(raw.pn)) : undefined
    return {
      poly: {
        pos, counts, verts,
        ...(e && w && e.length === w.length * 2 && !e.some((v) => v >= nv) ? { crease: { e, w } } : {}),
        ...(nrm && nrm.length === verts.length * 3 ? { nrm } : {}),
        ...(uv && uv.length === verts.length * 2 ? { uv } : {}),
        ...(mask && mask.length === nv ? { mask } : {}),
        ...(typeof raw.ps === 'number' && Number.isFinite(raw.ps) ? { smooth: raw.ps } : {})
      }
    }
  } catch {
    return null
  }
}

/** The saved texture tiles, if they make sense. */
function loadTiles(raw: SavedMesh): Partial<MeshAsset> {
  if (raw.tl !== 4 && raw.tl !== 9 && raw.tl !== 16) return {}
  if (!Array.isArray(raw.tm)) return { tiles: raw.tl }
  const tileMaps = raw.tm.slice(0, raw.tl).map((t) => Object.fromEntries(PICTURES.flatMap((k) => (picture(t?.[k]) ? [[k, t[k]]] : []))))
  return { tiles: raw.tl, tileMaps, ...(raw.ao === 1 ? { occlusion: true } : {}) }
}

const picture = (s: unknown): s is string => typeof s === 'string' && s.startsWith('data:image/')
const scalePair = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number' && Number.isFinite(n))

/** Puts saved meshes back in the store under their saved ids. Damaged entries are skipped. */
export function loadMeshes(saved: unknown): void {
  if (!saved || typeof saved !== 'object') return
  for (const [id, raw] of Object.entries(saved as Record<string, SavedMesh>)) {
    if (store.has(id) || !raw || typeof raw.p !== 'string' || typeof raw.n !== 'string') continue
    try {
      const positions = new Float32Array(unb64(raw.p))
      const normals = new Float32Array(unb64(raw.n))
      if (positions.length % 3 || normals.length !== positions.length) continue
      store.set(id, {
        positions,
        normals,
        ...(raw.uv ? { uvs: new Float32Array(unb64(raw.uv)) } : {}),
        ...(raw.c ? { colors: new Float32Array(unb64(raw.c)) } : {}),
        ...(raw.i ? { indices: new Uint32Array(unb64(raw.i)) } : {}),
        ...(picture(raw.map) ? { map: raw.map } : {}),
        ...(picture(raw.nm) ? { normalMap: raw.nm, ...(scalePair(raw.ns) ? { normalScale: raw.ns } : {}) } : {}),
        ...(picture(raw.orm) ? { ormMap: raw.orm, ...(raw.ao === 1 ? { occlusion: true } : {}) } : {}),
        ...loadTiles(raw),
        ...(loadPoly(raw) ?? {})
      })
    } catch {
      // A damaged mesh shows as a box; the rest of the file still opens.
    }
  }
}
