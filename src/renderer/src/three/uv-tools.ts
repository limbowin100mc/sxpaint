// Making an object paintable: freezing it into a model with a unique UV
// layout (xatlas), and carrying its look across. Whatever the material drew
// through the old UVs (a model's own pictures, gradients, patterns, procedural
// textures, earlier paint) is redrawn on the GPU into pictures over the new
// layout, so unwrapping changes nothing you can see.

import { attachUvs, clonePoly, type PolyMesh } from './poly'
import {
  BufferAttribute, BufferGeometry, Color, DataTexture, DoubleSide, Euler, FloatType, LinearFilter, Mesh, NoBlending, OrthographicCamera, RedFormat, RepeatWrapping,
  Scene, ShaderMaterial, SRGBColorSpace, UnsignedByteType, Vector3, WebGLRenderTarget, type MeshPhysicalMaterial, type Texture
} from 'three'
import { hasModifiers } from './modifiers'
import { addMesh, getMesh, hasTileMaps, meshGeometry, type MeshAsset } from './mesh-store'
import { newId } from '../engine/geom'
import { addData, getData } from './data-store'
import { displacementAt } from './materials'
import { addPictureSoon, pngUrl } from './pictures'
import { reliefHeights } from './relief'
import { heightLayer } from './displace'
import { disposeMaterial, getRenderer, makeMaterial, withPictures } from './renderer'
import type { SceneLayer } from './scene-layer'
import type { MaterialData, ObjectData, PaintLayer } from './types'
import { apartBy, forNewPoints, layoutOverlap, unwrapSoon, type UnwrapOutput } from './uv-unwrap'
import { composePaint, finishPaint, hasPaint, paintKey, paintSize, sliced } from './paint'
import { closestTiles, gridOf, joinPictures, tilesOf, triangleTiles } from './tiles'
import { TILE_UV, tileUniform } from './bake'

export interface UnwrapResult {
  object: string
  /** false when the model's own UVs were already fit for painting and were kept. */
  unwrapped: boolean
  charts?: number
  /** Share of the texture the islands cover, 0..1. */
  utilization?: number
  /** Texture tiles the layout is spread over, when more than one, and how many have any of the surface. */
  tiles?: number
  used?: number
  vertices: number
  triangles: number
  /** What the new pictures carry over from the old look. */
  kept: string[]
  /** What could not be carried over. */
  dropped: string[]
}

/** Whether the object's drawn geometry has a UV layout fit for painting: no overlaps, inside the square (or its texture tiles, `grid` each way). */
export function paintableUvs(geometry: BufferGeometry, grid = 1): boolean {
  const uv = geometry.getAttribute('uv')
  if (!uv) return false
  const idx = geometry.index ? Uint32Array.from(geometry.index.array as ArrayLike<number>) : null
  return layoutOverlap(uv.array as Float32Array, idx, 256, grid) < 0.01
}

const TRANSFER_VERT = /* glsl */ `
attribute vec2 uvOld;
uniform mat3 uTransform;
uniform vec3 uTile;
varying vec2 vOld;
${TILE_UV}
void main() {
  vOld = (uTransform * vec3(uvOld, 1.0)).xy;
  gl_Position = vec4(tileUv(uv, uTile) * 2.0 - 1.0, 0.0, 1.0);
}`

const TRANSFER_FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uTint;
uniform bool uEncode;
varying vec2 vOld;
vec3 toSrgb(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
void main() {
  vec4 t = texture2D(uMap, vOld);
  vec3 c = t.rgb * uTint;
  gl_FragColor = vec4(uEncode ? toSrgb(c) : c, 1.0);
}`

/**
 * Redraws pictures, as the old layout `uvOld` showed them, over the new layout
 * `uv`, at S x S. Texels off the islands copy their nearest neighbour so
 * filtering finds colour. Returns a PNG data URL. An old layout over texture
 * tiles comes in several `parts`, each with its own picture; `uTile` is the
 * tile of the new one that is drawn.
 */
async function transfer(parts: { geometry: BufferGeometry; texture: Texture; tint: Color }[], S: number, color: boolean, uTile: Vector3): Promise<string> {
  const px = await redrawn(parts, S, color, uTile)
  for (let i = 3; i < px.length; i += 4) px[i] = 255
  return pngUrl(canvasOf(px, S))
}

function canvasOf(px: Uint8Array, S: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = S
  const ctx = canvas.getContext('2d')!
  const img = ctx.createImageData(S, S)
  img.data.set(px)
  ctx.putImageData(img, 0, 0)
  return canvas
}

async function redrawn(parts: { geometry: BufferGeometry; texture: Texture; tint: Color }[], S: number, color: boolean, uTile: Vector3): Promise<Uint8Array> {
  const r = getRenderer()
  if (!r) throw new Error('Unwrapping needs WebGL, which is not available.')
  const mats = parts.map(({ texture, tint }) => new ShaderMaterial({
    uniforms: {
      uMap: { value: texture },
      uTransform: { value: (texture.updateMatrix(), texture.matrix) },
      uTint: { value: new Vector3(tint.r, tint.g, tint.b) },
      uEncode: { value: color && texture.colorSpace === SRGBColorSpace },
      uTile: { value: uTile }
    },
    vertexShader: TRANSFER_VERT,
    fragmentShader: TRANSFER_FRAG,
    side: DoubleSide,
    depthTest: false,
    depthWrite: false,
    blending: NoBlending
  }))
  const target = new WebGLRenderTarget(S, S, { type: UnsignedByteType, depthBuffer: false, generateMipmaps: false })
  const scene = new Scene()
  parts.forEach((p, i) => {
    const mesh = new Mesh(p.geometry, mats[i])
    mesh.frustumCulled = false
    scene.add(mesh)
  })
  const prev = r.getRenderTarget(), alpha = r.getClearAlpha(), clearColor = r.getClearColor(new Color())
  const px = new Uint8Array(S * S * 4)
  try {
    r.setRenderTarget(target)
    r.setClearColor(0x000000, 0)
    r.clear()
    r.render(scene, new OrthographicCamera(-1, 1, 1, -1, -1, 1))
    r.readRenderTargetPixels(target, 0, 0, S, S, px)
  } finally {
    r.setRenderTarget(prev)
    r.setClearColor(clearColor, alpha)
    target.dispose()
    for (const m of mats) m.dispose()
  }
  await sliced(dilate(px, S, S))
  return px
}

/** Grows covered texels (alpha > 0) outward `reach` steps into empty ones. */
function* dilate(px: Uint8Array, S: number, reach: number): Generator<void, void> {
  let front: number[] = []
  const filled = new Uint8Array(S * S)
  for (let i = 0; i < S * S; i++) if (px[i * 4 + 3] > 0) {
    filled[i] = 1
    front.push(i)
  }
  for (let step = 0; step < reach && front.length; step++) {
    const next: number[] = []
    let done = 0
    for (const i of front) {
      if ((++done & 0xffff) === 0) yield
      const x = i % S, y = (i / S) | 0
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy
        if (nx < 0 || ny < 0 || nx >= S || ny >= S) continue
        const j = ny * S + nx
        if (filled[j]) continue
        filled[j] = 1
        px[j * 4] = px[i * 4]
        px[j * 4 + 1] = px[i * 4 + 1]
        px[j * 4 + 2] = px[i * 4 + 2]
        px[j * 4 + 3] = 255
        next.push(j)
      }
    }
    front = next
  }
}

/** Puts each tile's triangles together (in their old order otherwise), so drawing a tile takes one stretch of them, not hundreds. */
function sortByTile(out: UnwrapOutput, grid: number): void {
  const of = triangleTiles(new BufferAttribute(out.uvs, 2), new BufferAttribute(out.indices, 1), grid)
  const sorted = new Uint32Array(out.indices.length)
  let at = 0
  for (let tile = 0; tile < grid * grid; tile++) for (let t = 0; t < of.length; t++) if (of[t] === tile) {
    sorted.set(out.indices.subarray(t * 3, t * 3 + 3), at)
    at += 3
  }
  out.indices = sorted
}

/** The same for polygon faces, which the triangles of an edited model are made from. */
function sortFaces(m: PolyMesh, grid: number): PolyMesh {
  const n = m.counts.length
  const start = new Uint32Array(n), tile = new Uint8Array(n)
  for (let f = 0, c = 0; f < n; c += m.counts[f++]) {
    start[f] = c
    let u = 0, v = 0
    for (let k = c; k < c + m.counts[f]; k++) {
      u += m.uv![k * 2] / m.counts[f]
      v += m.uv![k * 2 + 1] / m.counts[f]
    }
    tile[f] = Math.max(0, Math.min(grid - 1, Math.floor(v))) * grid + Math.max(0, Math.min(grid - 1, Math.floor(u)))
  }
  const order = Array.from({ length: n }, (_, f) => f).sort((a, b) => tile[a] - tile[b] || a - b)
  const corners = order.flatMap((f) => Array.from({ length: m.counts[f] }, (_, k) => start[f] + k))
  const pick = (a: Float32Array, k: number): Float32Array => Float32Array.from({ length: corners.length * k }, (_, i) => a[corners[Math.floor(i / k)] * k + (i % k)])
  return {
    ...m, counts: Uint32Array.from(order, (f) => m.counts[f]), verts: Uint32Array.from(corners, (c) => m.verts[c]), uv: pick(m.uv!, 2), ...(m.nrm ? { nrm: pick(m.nrm, 3) } : {})
  }
}

/** A shape key for the new layout: its own points, in the basis's new order and unit box, with the basis's triangles. */
function keyFor(key: MeshAsset, source: Uint32Array, basis: MeshAsset, size: number[], centre: Vector3, dims: Vector3): MeshAsset {
  const positions = forNewPoints(key.positions, source, 3), normals = forNewPoints(key.normals, source, 3)
  const mid = centre.toArray(), to = dims.toArray()
  for (let i = 0; i < positions.length; i += 3) {
    let l = 0
    for (let c = 0; c < 3; c++) {
      positions[i + c] = (positions[i + c] * size[c] - mid[c]) / to[c]
      normals[i + c] *= to[c] / size[c]
      l += normals[i + c] ** 2
    }
    for (let c = 0; c < 3; c++) normals[i + c] /= Math.sqrt(l) || 1
  }
  return { positions, normals, uvs: basis.uvs, indices: basis.indices, ...(basis.tiles ? { tiles: basis.tiles } : {}) }
}

/** The geometry cut by the tiles of its old layout. */
function oldPieces(g: BufferGeometry, oldUv: BufferAttribute, grid: number): { tile: number; geometry: BufferGeometry }[] {
  const of = triangleTiles(oldUv, g.index, grid)
  const index = g.index!.array
  return [...new Set(of)].map((tile) => {
    const part = new BufferGeometry()
    for (const [name, a] of Object.entries(g.attributes)) part.setAttribute(name, a)
    const mine: number[] = []
    of.forEach((x, t) => {
      if (x === tile) mine.push(index[t * 3], index[t * 3 + 1], index[t * 3 + 2])
    })
    part.setIndex(mine)
    return { tile, geometry: part }
  })
}

export const SHAPE_FIELDS: (keyof ObjectData)[] = [
  'points', 'holes', 'edge', 'round', 'bevel', 'profile', 'path', 'origin', 'smooth', 'section', 'closed', 'taper', 'roll', 'twist', 'deform', 'modifiers', 'curve', 'loft'
]

/** All that decides an object's surface and paint, to see whether it changed while something slow was going on. Moving and turning it is fine. */
export const lookState = (o: ObjectData | undefined): string => JSON.stringify({ ...o, position: null, rotation: null })

/**
 * Freezes the object into a model with its own non-overlapping UV layout, for
 * painting and baking. Its look is carried over as pictures. A model whose
 * own UVs are already fit is left alone, unless `force`. `tiles` spreads the
 * layout over that many texture tiles; left out, it keeps the number it has.
 */
export async function unwrapObject(scene: SceneLayer, id: string, opts: { force?: boolean; size?: number; tiles?: number } = {}): Promise<{ result: UnwrapResult; patch: Partial<ObjectData> | null }> {
  const own = scene.getObject(id)
  if (!own) throw new Error(`There is no object "${id}".`)
  // A new picture size counts from the start: the layout is packed for it, and the paint flattened at it.
  const o: ObjectData = opts.size === undefined ? own : { ...own, paint: { ...(own.paint ?? { layers: [] }), size: opts.size } }
  const asked = lookState(own)
  const drawn = scene.objectMesh(id)
  if (!drawn) throw new Error(`The object "${o.name}" isn't built yet.`)
  // Not as a rig bends it now: the bones go on bending the new one.
  const geometry = drawn.rest
  // Shape keys at rest above 0 are mixed into what is drawn: the layout is for the shape without them.
  const basis = o.shapeKeys?.length && o.shape === 'mesh' && !hasModifiers(o) && !o.deform && o.mesh ? meshGeometry(o.mesh) : geometry
  const pos = basis.getAttribute('position')
  const triangles = (geometry.index ? geometry.index.count : pos.count) / 3
  const plainMesh = o.shape === 'mesh' && !hasModifiers(o) && !o.deform
  const wasGrid = gridOf(o)
  const tiles = closestTiles(opts.tiles ?? tilesOf(o))
  const grid = Math.round(Math.sqrt(tiles))
  if (!opts.force && plainMesh && tiles === tilesOf(o) && paintableUvs(geometry, grid)) {
    return { result: { object: id, unwrapped: false, vertices: pos.count, triangles, kept: ['its own UV layout'], dropped: [] }, patch: null }
  }
  if (triangles > 400_000) throw new Error(`"${o.name}" has ${Math.round(triangles / 1000)}k triangles: too many to unwrap here. Simplify it first (Decimate modifier).`)

  // Unwrap at true proportions, so texel density is even across the model.
  const { w, h, d } = o.size
  const sx = Math.max(0.5, w), sy = Math.max(0.5, h), sz = Math.max(0.5, d)
  const n = pos.count
  const positions = new Float32Array(n * 3)
  const nor = basis.getAttribute('normal')
  const normals = nor ? new Float32Array(n * 3) : undefined
  for (let i = 0; i < n; i++) {
    positions[i * 3] = pos.getX(i) * sx
    positions[i * 3 + 1] = pos.getY(i) * sy
    positions[i * 3 + 2] = pos.getZ(i) * sz
    if (normals && nor) {
      const x = nor.getX(i) / sx, y = nor.getY(i) / sy, z = nor.getZ(i) / sz
      const l = Math.hypot(x, y, z) || 1
      normals[i * 3] = x / l
      normals[i * 3 + 1] = y / l
      normals[i * 3 + 2] = z / l
    }
  }
  // What else belongs to the points, and has to follow them into the new layout.
  const keys = plainMesh ? (o.shapeKeys ?? []).map((k) => getMesh(k.mesh)) : []
  const keysFit = keys.length > 0 && keys.every((k) => k?.positions.length === n * 3)
  const weights = o.skin?.count === n ? (getData(o.skin.weights) as Float32Array | undefined) : undefined
  const col = geometry.getAttribute('color')
  const uv = geometry.getAttribute('uv')
  const S = opts.size ?? paintSize(o)
  const out = await unwrapSoon({
    positions,
    normals,
    colors: col ? Float32Array.from({ length: n * 3 }, (_, k) => col.getComponent((k / 3) | 0, k % 3)) : undefined,
    uvs: uv ? Float32Array.from({ length: n * 2 }, (_, k) => uv.getComponent(k >> 1, k & 1)) : undefined,
    indices: geometry.index ? Uint32Array.from(geometry.index.array as ArrayLike<number>) : undefined,
    apart: apartBy([...(keysFit ? keys.map((k) => ({ values: k!.positions, each: 3 })) : []), ...(weights ? [{ values: weights, each: 8 }] : [])], n)
  }, { resolution: S, tiles })
  if (tiles > 1) sortByTile(out, grid)

  // Back to the unit box, refitted in case modifiers grew the shape past it.
  const count = out.positions.length / 3
  const min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity)
  for (let i = 0; i < count; i++) {
    min.min(new Vector3(out.positions[i * 3], out.positions[i * 3 + 1], out.positions[i * 3 + 2]))
    max.max(new Vector3(out.positions[i * 3], out.positions[i * 3 + 1], out.positions[i * 3 + 2]))
  }
  const dims = max.clone().sub(min).max(new Vector3(0.5, 0.5, 0.5))
  const centre = min.clone().add(max).multiplyScalar(0.5)
  const unitPos = new Float32Array(count * 3)
  const unitNor = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) {
    unitPos[i * 3] = (out.positions[i * 3] - centre.x) / dims.x
    unitPos[i * 3 + 1] = (out.positions[i * 3 + 1] - centre.y) / dims.y
    unitPos[i * 3 + 2] = (out.positions[i * 3 + 2] - centre.z) / dims.z
    if (out.normals) {
      // Squashing positions stretches normals the other way.
      const x = out.normals[i * 3] * dims.x, y = out.normals[i * 3 + 1] * dims.y, z = out.normals[i * 3 + 2] * dims.z
      const l = Math.hypot(x, y, z) || 1
      unitNor[i * 3] = x / l
      unitNor[i * 3 + 1] = y / l
      unitNor[i * 3 + 2] = z / l
    }
  }
  const asset: MeshAsset = { positions: unitPos, normals: unitNor, uvs: out.uvs, colors: out.colors, indices: out.indices, ...(tiles > 1 ? { tiles } : {}) }
  if (!out.normals) {
    const g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(unitPos, 3))
    g.setIndex(new BufferAttribute(out.indices, 1))
    g.computeVertexNormals()
    asset.normals = g.getAttribute('normal').array as Float32Array
    g.dispose()
  }

  // Carry the look across: draw what the material showed through the old UVs onto the new ones.
  const kept: string[] = [], dropped: string[] = []
  const patch: Partial<ObjectData> = {}
  for (const f of SHAPE_FIELDS) if (o[f] !== undefined) (patch as Record<string, unknown>)[f] = undefined
  finishPaint()
  const raise = o.material?.displacement && out.oldUvs ? { d: displacementAt(o.material, Math.max(w, h, d))!, map: reliefHeights(o, geometry, drawn.key) } : null
  let relief: { layer: PaintLayer; amount: number; mid: number } | null = null
  const pKey = paintKey(o, drawn.key)
  const painted = pKey ? composePaint(o, geometry, drawn.key, pKey, 0, true) : null
  const oldTiles = wasGrid > 1 && (painted || hasTileMaps(o.mesh)) ? wasGrid ** 2 : 1
  const shown = Array.from({ length: oldTiles }, (_, tile) =>
    makeMaterial({ ...o, ...(oldTiles > 1 ? { tile } : {}), ...(painted ? { painted: painted[tile], paintKey: pKey } : {}) }))
  // Patterns worked out as they are drawn have to be pictures here.
  const materials = shown.map((m) => withPictures(m) as MeshPhysicalMaterial)
  const material = materials.find((m) => m.map || m.roughnessMap) ?? materials[0]
  const tg = new BufferGeometry()
  tg.setAttribute('position', new BufferAttribute(unitPos, 3))
  tg.setAttribute('uv', new BufferAttribute(out.uvs, 2))
  if (out.oldUvs) tg.setAttribute('uvOld', new BufferAttribute(out.oldUvs, 2))
  tg.setIndex(new BufferAttribute(out.indices, 1))
  // The triangles of each old tile, to draw with that tile's pictures.
  const pieces = oldTiles > 1 && out.oldUvs ? oldPieces(tg, new BufferAttribute(out.oldUvs, 2), wasGrid) : [{ tile: 0, geometry: tg }]
  const redraw = async (which: 'map' | 'roughnessMap', tint: (m: MeshPhysicalMaterial) => Color, color: boolean): Promise<string[]> => {
    const parts = pieces.flatMap((p) => {
      const m = materials[p.tile], texture = m[which]
      return texture ? [{ geometry: p.geometry, texture, tint: tint(m) }] : []
    })
    const urls: string[] = []
    for (let tile = 0; tile < tiles; tile++) {
      urls.push(await transfer(parts, S, color, tileUniform(tiles > 1 ? { index: tile, grid } : undefined)))
      // Several large pictures take a while: let the window breathe between them.
      if (tiles > 1) await new Promise((next) => setTimeout(next, 0))
    }
    return urls
  }
  const put = (which: 'map' | 'ormMap', urls: string[]): void => {
    if (tiles === 1) asset[which] = urls[0]
    else {
      asset.tileMaps ??= urls.map(() => ({}))
      urls.forEach((u, i) => (asset.tileMaps![i][which] = u))
    }
  }
  try {
    if (material.map && out.oldUvs) {
      put('map', await redraw('map', (m) => m.color.clone(), true))
      // The picture now holds the whole colour.
      patch.color = '#ffffff'
      kept.push('colour')
    } else if (material.map) {
      dropped.push('colour picture (the shape had no UVs to read it through)')
    }
    if (material.roughnessMap && out.oldUvs) {
      put('ormMap', await redraw('roughnessMap', (m) => new Color(1, m.roughness, m.metalness), false))
      // Its numbers are now in the picture: the material's own factors step aside.
      const m: MaterialData = { ...(o.material ?? {}), roughness: 1, metalness: 1 }
      patch.material = m
      kept.push('roughness and metal')
    }
    if (raise?.map) {
      const { cover, height, amount, mid } = heightLayer(raise.map.data, raise.d, Math.max(w, h, d))
      const texture = new DataTexture(Float32Array.from(cover), raise.map.size, raise.map.size, RedFormat, FloatType)
      texture.minFilter = texture.magFilter = LinearFilter
      texture.wrapS = texture.wrapT = RepeatWrapping
      texture.needsUpdate = true
      const ids: string[] = []
      for (let tile = 0; tile < tiles; tile++) {
        const px = await redrawn([{ geometry: tg, texture, tint: new Color(1, 1, 1) }], S, false, tileUniform(tiles > 1 ? { index: tile, grid } : undefined))
        for (let i = 0; i < px.length; i += 4) {
          px[i + 3] = px[i]
          px[i] = px[i + 1] = px[i + 2] = 255
        }
        ids.push(await addPictureSoon(canvasOf(px, S)))
      }
      texture.dispose()
      relief = { layer: { id: newId(), name: 'Raised detail', height, mask: { kind: 'painted' }, paint: tiles > 1 ? joinPictures(ids) : ids[0] }, amount, mid }
    }
    if ((material.normalMap || material.bumpMap) && !relief) dropped.push('relief and normal pictures (paint height instead)')
  } finally {
    shown.forEach(disposeMaterial)
    for (const p of pieces) p.geometry.dispose()
    tg.dispose()
  }
  if (o.material?.textures?.length || o.material?.nodes) patch.material = { ...(patch.material ?? o.material), textures: undefined, nodes: undefined }
  if (relief) {
    // The heights are a paint layer now. Over several tiles painted height isn't made into real shape (relief.ts), only shaded.
    const { amount, mid } = relief, own = o.material!.displacement!
    const displacement = tiles > 1 ? undefined : { ...own, amount: (own.amount * amount) / raise!.d.amount, mid }
    patch.material = { ...(patch.material ?? o.material), displacement }
    if (tiles > 1) dropped.push('the real shape of the raised detail (over several textures it is shading only)')
    kept.push(tiles > 1 ? 'raised detail (as shading)' : 'raised detail (as a paint layer)')
  } else if (raise && (o.material!.textures?.length || o.material!.nodes || hasPaint(o))) {
    patch.material = { ...(patch.material ?? o.material), displacement: undefined }
    dropped.push('raised detail')
  }
  for (const f of ['gradient', 'pattern', 'surface'] as const) if (o[f] !== undefined) patch[f] = undefined
  // Paint is baked into the new pictures, so the layers start fresh on top of it.
  if (hasPaint(o)) {
    patch.paint = { ...(o.paint!.size ? { size: o.paint!.size } : {}), layers: [] }
    kept.push('paint (flattened)')
  }
  if (relief) patch.paint = { ...(patch.paint ?? o.paint ?? {}), layers: [relief.layer] }
  if (tiles > 1) patch.paint = { ...(patch.paint ?? o.paint ?? { layers: [] }), tiles }
  else if (o.paint?.tiles) {
    const { tiles: _was, ...rest } = patch.paint ?? o.paint
    patch.paint = rest
  }
  // A model's own normal picture belongs to its old layout.
  const old = o.mesh ? getMesh(o.mesh) : undefined
  if ((old?.normalMap || old?.tileMaps?.some((t) => t.normalMap)) && !dropped.length) dropped.push('the model\'s normal picture')
  // A model with polygon faces keeps them, now with the new layout's texture coordinates.
  if (plainMesh && old?.poly) {
    const p = clonePoly(old.poly)
    for (let i = 0; i < p.pos.length; i += 3) {
      // Rounded as the unwrapped positions were, so they match exactly.
      p.pos[i] = (Math.fround(old.poly.pos[i] * sx) - centre.x) / dims.x
      p.pos[i + 1] = (Math.fround(old.poly.pos[i + 1] * sy) - centre.y) / dims.y
      p.pos[i + 2] = (Math.fround(old.poly.pos[i + 2] * sz) - centre.z) / dims.z
    }
    const withUv = attachUvs(p, unitPos, out.uvs, out.indices)
    if (withUv) asset.poly = tiles > 1 ? sortFaces(withUv, grid) : withUv
  }

  patch.shape = 'mesh'
  patch.mesh = addMesh(asset)
  if (o.shapeKeys?.length) {
    // Each key is a mesh of its own with the same points: split and refitted as the basis was.
    if (keysFit) patch.shapeKeys = o.shapeKeys.map((k, i) => ({ ...k, mesh: addMesh(keyFor(keys[i]!, out.source, asset, [sx, sy, sz], centre, dims)) }))
    else {
      patch.shapeKeys = undefined
      dropped.push('shape keys')
    }
  }
  if (weights) patch.skin = { ...o.skin!, weights: addData(forNewPoints(weights, out.source, 8)), count }
  else if (o.skin) dropped.push('the skin weights (bind it to the rig again)')
  if (o.pointCache) {
    patch.pointCache = undefined
    dropped.push('the simulated motion (bake it again)')
  }
  if (Math.abs(dims.x - sx) > 0.01 || Math.abs(dims.y - sy) > 0.01 || Math.abs(dims.z - sz) > 0.01 || centre.length() > 0.01) {
    patch.size = { w: dims.x, h: dims.y, d: dims.z }
    // The centre moved in the object's own frame: move the object to match (doc y runs down).
    const shift = centre.clone().applyEuler(new Euler(own.rotation.x, own.rotation.y, own.rotation.z, 'XYZ'))
    patch.position = { x: own.position.x + shift.x, y: own.position.y - shift.y, z: (own.position.z ?? 0) + shift.z }
  }
  if (opts.size !== undefined) patch.paint = { ...(patch.paint ?? o.paint ?? { layers: [] }), size: opts.size }
  // The window stayed usable all along: a layout for a shape that has changed since is no good.
  if (lookState(scene.getObject(id)) !== asked) throw new Error(`"${o.name}" was changed while it was being unwrapped. Try again.`)
  return {
    result: { object: id, unwrapped: true, charts: out.charts, utilization: Math.round(out.utilization * 1000) / 1000, ...(tiles > 1 ? { tiles, used: out.used } : {}), vertices: count, triangles: out.indices.length / 3, kept, dropped },
    patch
  }
}
