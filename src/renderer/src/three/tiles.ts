// Texture tiles: a model's surface spread over several square pictures, so it
// can hold more detail than one picture can. The layout is the usual one
// (UDIM): texture coordinates run past 1, and the whole part says which tile
// a triangle lies in. Tiles count left to right, then down, in a square of
// `grid` x `grid`.
//
// The layout belongs to the model (MeshAsset.tiles); PaintData.tiles is what
// was asked for when it was unwrapped.

import { BufferAttribute, BufferGeometry, type InterleavedBufferAttribute, type Material } from 'three'
import type { BakeTile } from './bake'
import { getMesh } from './mesh-store'
import type { ObjectData } from './types'

export const TILE_COUNTS = [1, 4, 9, 16]

/** The nearest tile count that makes a square. */
export function closestTiles(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return 1
  return TILE_COUNTS.reduce((best, x) => (Math.abs(x - n) < Math.abs(best - n) ? x : best), 1)
}

/** How many tiles the object's layout is spread over, each way: 1 for an ordinary layout. */
export function gridOf(o: { mesh?: string; shape?: string }): number {
  const n = o.mesh ? getMesh(o.mesh)?.tiles : undefined
  return n ? Math.round(Math.sqrt(closestTiles(n))) : 1
}

export const tilesOf = (o: ObjectData): number => gridOf(o) ** 2

/** Tile `index` of a layout, or undefined for one that has no tiles. */
export const bakeTile = (index: number, grid: number): BakeTile | undefined => (grid > 1 ? { index, grid } : undefined)

const clampCell = (v: number, grid: number): number => Math.max(0, Math.min(grid - 1, Math.floor(v)))

/** The tile each triangle lies in, by its middle. */
export function triangleTiles(uv: BufferAttribute | InterleavedBufferAttribute, index: BufferAttribute | null, grid: number): Uint8Array {
  const count = Math.floor((index ? index.count : uv.count) / 3)
  const out = new Uint8Array(count)
  for (let t = 0; t < count; t++) {
    const a = index ? index.getX(t * 3) : t * 3, b = index ? index.getX(t * 3 + 1) : t * 3 + 1, c = index ? index.getX(t * 3 + 2) : t * 3 + 2
    const u = (uv.getX(a) + uv.getX(b) + uv.getX(c)) / 3, v = (uv.getY(a) + uv.getY(b) + uv.getY(c)) / 3
    out[t] = clampCell(v, grid) * grid + clampCell(u, grid)
  }
  return out
}

/** Which tiles have any surface on them. */
export function usedTiles(geometry: BufferGeometry, grid: number): number[] {
  const uv = geometry.getAttribute('uv')
  if (grid <= 1 || !uv) return [0]
  return [...new Set(triangleTiles(uv, geometry.index, grid))].sort((a, b) => a - b)
}

/** Lets a geometry be drawn with one material per tile. The triangles keep their order: picking and mesh editing count on it. */
export function groupTiles(geometry: BufferGeometry, grid: number): void {
  const uv = geometry.getAttribute('uv')
  if (grid <= 1 || !uv || geometry.userData.tileGroups === grid) return
  geometry.clearGroups()
  const tiles = triangleTiles(uv, geometry.index, grid)
  for (let from = 0, t = 1; t <= tiles.length; t++) {
    if (t < tiles.length && tiles[t] === tiles[from]) continue
    geometry.addGroup(from * 3, (t - from) * 3, tiles[from])
    from = t
  }
  geometry.userData.tileGroups = grid
}

export interface TilePart {
  tile: number
  /** The tile's triangles with only the points they use. Texture coordinates run 0 to 1. */
  geometry: BufferGeometry
  /** The point of the whole geometry each point came from. */
  from: Uint32Array
}

/** A geometry cut into one geometry per tile. Morph targets are not carried. */
export function splitTiles(geometry: BufferGeometry, grid: number): TilePart[] {
  const uv = geometry.getAttribute('uv')
  if (grid <= 1 || !uv) return []
  const index = geometry.index
  const tiles = triangleTiles(uv, index, grid)
  const out: TilePart[] = []
  for (const tile of [...new Set(tiles)].sort((a, b) => a - b)) {
    const to = new Int32Array(uv.count).fill(-1)
    const from: number[] = [], indices: number[] = []
    for (let t = 0; t < tiles.length; t++) {
      if (tiles[t] !== tile) continue
      for (let k = 0; k < 3; k++) {
        const v = index ? index.getX(t * 3 + k) : t * 3 + k
        if (to[v] < 0) {
          to[v] = from.length
          from.push(v)
        }
        indices.push(to[v])
      }
    }
    const g = new BufferGeometry()
    for (const [name, src] of Object.entries(geometry.attributes)) {
      const n = src.itemSize
      const data = new Float32Array(from.length * n)
      for (let i = 0; i < from.length; i++) for (let c = 0; c < n; c++) data[i * n + c] = src.getComponent(from[i], c)
      if (name === 'uv') {
        const tx = tile % grid, ty = Math.floor(tile / grid)
        for (let i = 0; i < from.length; i++) {
          data[i * 2] -= tx
          data[i * 2 + 1] -= ty
        }
      }
      g.setAttribute(name, new BufferAttribute(data, n))
    }
    g.setIndex(indices)
    out.push({ tile, geometry: g, from: Uint32Array.from(from) })
  }
  return out
}

/** The material a tile is drawn with, of an object's one or many. */
export const tileMaterial = <M extends Material>(m: M | M[], tile: number): M => (Array.isArray(m) ? (m[tile] ?? m[0]) : m)

/** An object's materials, each once. */
export const materialsOf = <M extends Material>(m: M | M[] | undefined): M[] => (m ? [...new Set([m].flat() as M[])] : [])

// ── One name for the pictures of several tiles ─────────────────────────────
// A painted layer names one picture. Over tiles it names one per tile, joined
// by commas in tile order, empty where a tile has no paint.

export const tilePicture = (name: string | undefined, tile: number): string | undefined => (name?.includes(',') ? name.split(',')[tile] || undefined : tile === 0 ? name : undefined)

export function joinPictures(ids: (string | undefined)[]): string | undefined {
  if (!ids.some(Boolean)) return undefined
  return ids.length === 1 ? ids[0] : Array.from(ids, (x) => x ?? '').join(',')
}
