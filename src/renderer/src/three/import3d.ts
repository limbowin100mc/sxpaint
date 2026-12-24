// Opens 3D models made elsewhere: glTF/GLB, OBJ (+MTL), STL, PLY, FBX, 3MF
// and USD/USDZ with three.js's loaders, and .blend, Alembic, Collada and X3D
// through Blender when it is installed. Every mesh becomes an ordinary sxpaint
// object of shape 'mesh' (its triangles in mesh-store.ts), with a physical
// material read from the model's, so it can be restyled like anything drawn
// here. A model of several parts arrives as one group named after the file.

import {
  Box3, BufferAttribute, BufferGeometry, Color, DataTexture, Group, InstancedMesh, LoadingManager, Matrix3, Matrix4,
  Mesh, MeshBasicMaterial, MeshLambertMaterial, MeshPhongMaterial, MeshPhysicalMaterial, MeshStandardMaterial, Object3D, Texture, Vector3,
  type AnimationClip, type Material, type SkinnedMesh
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js'
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js'
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js'
import { USDLoader } from 'three/examples/jsm/loaders/USDLoader.js'
import { TGALoader } from 'three/examples/jsm/loaders/TGALoader.js'
import dracoWrapperUrl from 'three/examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js?url'
import dracoWasmUrl from 'three/examples/jsm/libs/draco/gltf/draco_decoder.wasm?url'
import { editor } from '../engine/editor'
import { newId } from '../engine/geom'
import { addMesh, type MeshAsset } from './mesh-store'
import { ensureScene, visibleCenter } from './objects'
import type { SceneLayer } from './scene-layer'
import { sceneEdit, selectNode } from './state'
import { addActions } from '../motion/clips'
import type { BoneData, Finish, MaterialData, ObjectData } from './types'
import { addData } from './data-store'
import { PART_KEY } from './gltf-combine'
import { isPosed, partWeights, poseReader, readSkeleton, rideOn, skeletonActions, skeletonBones, skinnedMatrix, type FileSkeleton, type Placement } from './skeleton-import'

/** Read here with three.js. */
export const MODEL_EXTENSIONS = ['glb', 'gltf', 'obj', 'stl', 'ply', 'fbx', '3mf', 'usdz', 'usda', 'usdc', 'usd']
/** Read through Blender, when it is installed. */
export const BLENDER_MODEL_EXTENSIONS = ['blend', 'abc', 'dae', 'x3d', 'wrl']

export function modelExtension(name: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(name)
  return m ? m[1].toLowerCase() : ''
}

export function isModelFile(name: string): boolean {
  const ext = modelExtension(name)
  return MODEL_EXTENSIONS.includes(ext) || BLENDER_MODEL_EXTENSIONS.includes(ext)
}

/** Most triangles a model may bring in. Past it, decimate in Blender first. */
const MAX_TRIANGLES = 3_000_000
/** Past this many parts, parts that look alike are merged so the scene stays quick. */
const MERGE_ABOVE = 96

// ── Reading a file ────────────────────────────────────────────────────────

interface Loaded {
  root: Object3D
  warnings: string[]
  /** STL and PLY carry no materials: their colours are the vertex colours. */
  plain: boolean
  clips: AnimationClip[]
}

const baseName = (url: string): string => {
  let u = url
  try {
    u = decodeURIComponent(url)
  } catch {
    // keep as given
  }
  return u.split(/[\\/]/).pop()!.split('?')[0].toLowerCase()
}

/** A loading manager that finds the files a model names among `files`, and says when it has loaded them all. */
function trackingManager(files: Map<string, string>, missing: Set<string>): { manager: LoadingManager; idle: () => Promise<void> } {
  let pending = 0
  let waiters: (() => void)[] = []
  const settle = (): void => {
    if (pending > 0) return
    const w = waiters
    waiters = []
    w.forEach((fn) => fn())
  }
  const manager = new LoadingManager()
  manager.itemStart = () => void pending++
  manager.itemEnd = () => {
    pending--
    settle()
  }
  manager.itemError = (url: string) => {
    if (!url.startsWith('data:') && !url.startsWith('blob:')) missing.add(baseName(url))
  }
  manager.setURLModifier((url) => {
    if (url.startsWith('data:') || url.startsWith('blob:')) return url
    const found = files.get(baseName(url))
    if (found) return found
    missing.add(baseName(url))
    return url
  })
  manager.addHandler(/\.tga$/i, new TGALoader(manager))
  const idle = (): Promise<void> =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, 20_000)
      waiters.push(() => {
        clearTimeout(t)
        resolve()
      })
      settle()
    })
  return { manager, idle }
}

let draco: DRACOLoader | null = null
function dracoLoader(manager: LoadingManager): DRACOLoader {
  if (!draco) {
    draco = new DRACOLoader(manager)
    // The decoder files are bundled under hashed names, not in one folder.
    const urls: Record<string, string> = { 'draco_wasm_wrapper.js': dracoWrapperUrl, 'draco_decoder.wasm': dracoWasmUrl }
    const d = draco as unknown as { _loadLibrary(url: string, type: string): Promise<unknown> }
    const load = d._loadLibrary.bind(draco)
    d._loadLibrary = (url, type) => load(urls[url] ?? url, type)
    draco.setDecoderConfig({ type: 'wasm' })
  }
  return draco
}

/** Reads the files beside a model that it names (textures, .bin buffers, .mtl libraries) into blob URLs. */
async function siblingFiles(path: string | undefined, bytes: Uint8Array): Promise<{ files: Map<string, string>; texts: string[]; urls: string[] }> {
  const files = new Map<string, string>()
  const texts: string[] = []
  const urls: string[] = []
  if (!path || !window.sxpaint?.listModelSiblings) return { files, texts, urls }
  const list = await window.sxpaint.listModelSiblings(path)
  // Only files whose name the model (or its material library) mentions: a model in Downloads mustn't read the whole folder.
  let haystack = new TextDecoder('latin1').decode(bytes.length > 64e6 ? bytes.subarray(0, 64e6) : bytes).toLowerCase()
  const take = async (pick: (n: string) => boolean): Promise<void> => {
    for (const f of list) {
      const key = f.name.toLowerCase()
      if (files.has(key) || !pick(key) || !haystack.includes(key)) continue
      const read = await window.sxpaint!.readFile(f.path)
      if (!read) continue
      if (key.endsWith('.mtl')) {
        const text = new TextDecoder().decode(read.data)
        texts.push(text)
        haystack += text.toLowerCase()
      }
      const url = URL.createObjectURL(new Blob([read.data as BlobPart]))
      urls.push(url)
      files.set(key, url)
    }
  }
  await take((n) => n.endsWith('.mtl') || n.endsWith('.bin'))
  await take(() => true)
  return { files, texts, urls }
}

async function loadModel(bytes: Uint8Array, name: string, path?: string): Promise<Loaded> {
  const ext = modelExtension(name)
  const warnings: string[] = []
  const { files, urls } = await siblingFiles(path, bytes)
  const missing = new Set<string>()
  const { manager, idle } = trackingManager(files, missing)
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  let root: Object3D
  let plain = false
  let clips: AnimationClip[] = []
  try {
    if (ext === 'glb' || ext === 'gltf') {
      const loader = new GLTFLoader(manager).setDRACOLoader(dracoLoader(manager)).setMeshoptDecoder(MeshoptDecoder)
      const gltf = await loader.parseAsync(ext === 'gltf' ? new TextDecoder().decode(bytes) : buffer, '')
      root = gltf.scene
      clips = gltf.animations ?? []
    } else if (ext === 'obj') {
      const text = new TextDecoder().decode(bytes)
      const loader = new OBJLoader(manager)
      const lib = /^mtllib\s+(.+)$/m.exec(text)?.[1]?.trim()
      if (lib) {
        const url = files.get(baseName(lib))
        if (url) {
          const mtlText = await (await fetch(url)).text()
          const mats = new MTLLoader(manager).parse(mtlText, '')
          mats.preload()
          loader.setMaterials(mats)
        } else warnings.push(`its material library ${lib} wasn't found beside it, so it has plain grey materials`)
      }
      root = loader.parse(text)
    } else if (ext === 'stl') {
      const geo = new STLLoader(manager).parse(buffer)
      root = new Mesh(geo, new MeshStandardMaterial({ color: '#c8c8cc', roughness: 0.55, vertexColors: !!geo.getAttribute('color') }))
      plain = true
    } else if (ext === 'ply') {
      const geo = new PLYLoader(manager).parse(buffer)
      if (!geo.index && !(geo.getAttribute('position')?.count >= 3)) throw new Error('This PLY file has no faces (a point cloud can\'t become a solid).')
      root = new Mesh(geo, new MeshStandardMaterial({ color: '#c8c8cc', roughness: 0.55, vertexColors: !!geo.getAttribute('color') }))
      plain = true
    } else if (ext === 'fbx') {
      root = new FBXLoader(manager).parse(buffer, '')
      clips = (root as Group & { animations?: AnimationClip[] }).animations ?? []
      // Blender writes FBX colours as linear light, where the loader (and most other apps) take them for sRGB.
      if (/Blender \([a-z ]*FBX IO\)/.test(new TextDecoder('latin1').decode(bytes.subarray(0, 20_000)))) {
        const seen = new Set<Material>()
        root.traverse((n) => {
          for (const m of [(n as Mesh).material ?? []].flat()) {
            if (seen.has(m)) continue
            seen.add(m)
            const c = m as Material & { color?: Color; emissive?: Color }
            c.color?.convertLinearToSRGB()
            c.emissive?.convertLinearToSRGB()
          }
        })
      }
    } else if (ext === '3mf') {
      root = new ThreeMFLoader(manager).parse(buffer)
    } else if (ext === 'usdz' || ext === 'usda' || ext === 'usdc' || ext === 'usd') {
      root = await new Promise<Object3D>((resolve, reject) => {
        const loader = new USDLoader(manager)
        let group: Object3D | null = null
        try {
          group = loader.parse(ext === 'usda' ? new TextDecoder().decode(bytes) : buffer, '', (g: Object3D) => resolve(g), reject) as Object3D
        } catch (e) {
          reject(e)
          return
        }
        // Older loaders return the group without calling back.
        setTimeout(() => group && resolve(group), 0)
      })
    } else {
      throw new Error(`sxpaint can't read .${ext} models.`)
    }
    await idle()
  } finally {
    // Textures have been decoded into images by now; the blobs can go.
    setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 30_000)
  }
  if (missing.size) warnings.push(`couldn't find ${[...missing].slice(0, 4).join(', ')}${missing.size > 4 ? ` and ${missing.size - 4} more` : ''} beside the model`)
  return { root, warnings, plain, clips }
}

// ── From three.js meshes to parts ─────────────────────────────────────────

interface Look {
  color: string
  finish: Finish
  material?: MaterialData
  opacity?: number
  glow?: number
  map?: string
  /** Tangent-space normal map, stored the way glTF reads pictures. */
  normalMap?: string
  normalScale?: [number, number]
  /** Roughness in green and metal in blue, as glTF packs them; ambient occlusion in red when `occlusion`. */
  ormMap?: string
  occlusion?: boolean
}

interface Part {
  name: string
  geometry: BufferGeometry
  look: Look
  /** Joints and weights per point, when the part moves with a skeleton. */
  weights?: Float32Array
  /** Shape keys: points and normals of each, in the model's space like the geometry. */
  keys?: { name: string; value: number; positions: BufferAttribute; normals: BufferAttribute }[]
}

/** Most shape keys a part brings in (a full face set is 52). */
const MAX_KEYS = 72

function textureDataUrl(t: Texture | null | undefined): string | undefined {
  return textureCanvas(t)?.toDataURL('image/png')
}

/** A model texture drawn onto a canvas (at most 2048 px), the way glTF reads pictures. */
function textureCanvas(t: Texture | null | undefined, size?: { w: number; h: number }): HTMLCanvasElement | undefined {
  if (!t) return undefined
  const img = t.image as (CanvasImageSource & { width: number; height: number }) | { data: ArrayLike<number>; width: number; height: number } | undefined
  if (!img || !img.width || !img.height) return undefined
  const scale = Math.min(1, 2048 / Math.max(img.width, img.height))
  const w = size?.w ?? Math.max(1, Math.round(img.width * scale)), h = size?.h ?? Math.max(1, Math.round(img.height * scale))
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')!
  if (t instanceof DataTexture || 'data' in img) {
    // Raw pixels (TGA, some FBX and USD textures): rows are already in the order the UVs read them.
    const d = (img as { data: ArrayLike<number> }).data
    const src = document.createElement('canvas')
    src.width = img.width
    src.height = img.height
    const id = new ImageData(img.width, img.height)
    const channels = d.length / (img.width * img.height)
    for (let i = 0, j = 0; i < img.width * img.height; i++, j += channels) {
      id.data[i * 4] = d[j]
      id.data[i * 4 + 1] = d[j + (channels > 1 ? 1 : 0)]
      id.data[i * 4 + 2] = d[j + (channels > 2 ? 2 : 0)]
      id.data[i * 4 + 3] = channels > 3 ? d[j + 3] : 255
    }
    src.getContext('2d')!.putImageData(id, 0, 0)
    ctx.drawImage(src, 0, 0, w, h)
  } else {
    // Stored the way glTF reads pictures (flipY off): a picture loaded flipped is drawn upside down.
    if (t.flipY) {
      ctx.translate(0, h)
      ctx.scale(1, -1)
    }
    try {
      ctx.drawImage(img as CanvasImageSource, 0, 0, w, h)
    } catch {
      return undefined
    }
  }
  return c
}

/**
 * Roughness and metal pictures packed into one, as glTF does (roughness in
 * green, metal in blue), so a part with only one of them keeps the other at
 * its plain value.
 */
function ormDataUrl(rough: Texture | null, metal: Texture | null, ao: Texture | null = null): string | undefined {
  // One picture holding them all, as glTF exporters usually write it.
  if (rough && rough === metal && (!ao || ao === rough)) return textureDataUrl(rough)
  const first = textureCanvas(rough ?? metal ?? ao)
  if (!first) return undefined
  const w = first.width, h = first.height
  const read = (t: Texture | null): Uint8ClampedArray | null => {
    if (!t) return null
    const c = t === (rough ?? metal ?? ao) ? first : textureCanvas(t, { w, h })
    return c ? c.getContext('2d')!.getImageData(0, 0, w, h).data : null
  }
  const r = read(rough), m = read(metal), o = read(ao)
  const out = document.createElement('canvas')
  out.width = w
  out.height = h
  const ctx = out.getContext('2d')!
  const img = ctx.createImageData(w, h)
  for (let i = 0; i < w * h * 4; i += 4) {
    img.data[i] = o ? o[i] : 255
    img.data[i + 1] = r ? r[i + 1] : 255
    img.data[i + 2] = m ? m[i + 2] : 255
    img.data[i + 3] = 255
  }
  ctx.putImageData(img, 0, 0)
  return out.toDataURL('image/png')
}

function hex(c: Color): string {
  return `#${c.getHexString()}`
}

function finishFor(rough: number, metal: number, transmission: number): Finish {
  if (transmission > 0.5) return 'glass'
  if (metal > 0.5) return rough < 0.2 ? 'polished-metal' : rough < 0.5 ? 'satin-metal' : 'dull-metal'
  return rough > 0.7 ? 'matte' : 'gloss'
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000

/** Glass depths in a file are in its own units; ours are in pixels. */
function inPixels(m: MaterialData, scale: number): MaterialData {
  const out = { ...m }
  if (m.thickness !== undefined) out.thickness = round3(m.thickness * scale)
  if (m.attenuationDistance !== undefined) out.attenuationDistance = round3(m.attenuationDistance * scale)
  return out
}

function lookOf(mat: Material | undefined): Look {
  if (!mat) return { color: '#c8c8cc', finish: 'gloss', material: { roughness: 0.55, metalness: 0 } }
  let rough = 0.6, metal = 0
  let normalMap: string | undefined, ormMap: string | undefined, normalScale: [number, number] | undefined
  let occlusion = false
  const m: MaterialData = {}
  const anyMat = mat as Material & { color?: Color; map?: Texture | null; emissive?: Color; emissiveIntensity?: number; opacity: number; transparent: boolean }
  if (mat instanceof MeshStandardMaterial) {
    rough = mat.roughness
    metal = mat.metalness
    // The pictures scale these values, as in glTF.
    // Ambient occlusion reads the red channel, so it shares the roughness-metal picture.
    if (mat.aoMap) occlusion = true
    if (mat.roughnessMap || mat.metalnessMap || mat.aoMap) ormMap = ormDataUrl(mat.roughnessMap, mat.metalnessMap, mat.aoMap)
    if (mat.normalMap) {
      normalMap = textureDataUrl(mat.normalMap)
      normalScale = [round3(mat.normalScale.x), round3(mat.normalScale.y)]
    }
    if (mat instanceof MeshPhysicalMaterial) {
      if (mat.transmission > 0) {
        m.transmission = round3(mat.transmission)
        m.ior = round3(mat.ior)
        if (mat.thickness > 0) m.thickness = mat.thickness
        if (mat.thickness > 0 && Number.isFinite(mat.attenuationDistance) && mat.attenuationDistance > 0) {
          m.attenuationColor = hex(mat.attenuationColor)
          m.attenuationDistance = mat.attenuationDistance
        }
      }
      if (mat.clearcoat > 0) {
        m.clearcoat = round3(mat.clearcoat)
        m.clearcoatRoughness = round3(mat.clearcoatRoughness)
      }
      if (mat.sheen > 0) {
        // glTF keeps the strength in the colour; ours is a strength and a full colour.
        const k = Math.max(mat.sheenColor.r, mat.sheenColor.g, mat.sheenColor.b)
        if (k > 0) {
          m.sheen = round3(mat.sheen * Math.min(1, k))
          m.sheenRoughness = round3(mat.sheenRoughness)
          m.sheenColor = hex(mat.sheenColor.clone().multiplyScalar(1 / Math.max(k, 1e-6)))
        }
      }
      if (Math.abs(mat.specularIntensity - 1) > 0.001) m.specular = round3(mat.specularIntensity)
      if (mat.specularColor.getHex() !== 0xffffff) m.specularColor = hex(mat.specularColor)
      if (mat.iridescence > 0) m.iridescence = round3(mat.iridescence)
      if (mat.anisotropy > 0) m.anisotropy = round3(mat.anisotropy)
    }
  } else if (mat instanceof MeshPhongMaterial) {
    // Blinn-Phong shininess to roughness, the usual way round.
    rough = Math.sqrt(2 / (Math.max(0, mat.shininess) + 2))
  } else if (mat instanceof MeshLambertMaterial || mat instanceof MeshBasicMaterial) {
    rough = 0.9
  }
  // The finish it lands on may have a clear coat of its own (gloss does): only what the file says counts.
  m.clearcoat ??= 0
  m.roughness = round3(Math.max(0, Math.min(1, rough)))
  m.metalness = round3(Math.max(0, Math.min(1, metal)))
  const look: Look = {
    color: anyMat.color ? hex(anyMat.color) : '#c8c8cc',
    finish: finishFor(rough, metal, m.transmission ?? 0),
    material: m
  }
  if (anyMat.transparent && anyMat.opacity < 0.999 && !m.transmission) look.opacity = round3(Math.max(0.05, anyMat.opacity))
  if (anyMat.emissive && anyMat.emissive.getHex() !== 0) {
    const e = anyMat.emissive
    const k = Math.max(e.r, e.g, e.b) * (anyMat.emissiveIntensity ?? 1)
    if (k > 0.02) look.glow = round3(Math.min(4, k))
  }
  const map = textureDataUrl(anyMat.map)
  if (map) look.map = map
  if (normalMap) {
    look.normalMap = normalMap
    look.normalScale = normalScale
  }
  if (ormMap) look.ormMap = ormMap
  if (ormMap && occlusion) look.occlusion = true
  return look
}

const pictureKey = (s: string | undefined): string => (s ? s.length + s.slice(-64) : '')
const lookKey = (l: Look): string => JSON.stringify({ ...l, map: pictureKey(l.map), normalMap: pictureKey(l.normalMap), ormMap: pictureKey(l.ormMap) })

/** A mesh's triangles in the model's world space, one geometry per material. */
function bakedPieces(mesh: Mesh, matrix: Matrix4): { geometry: BufferGeometry; material: Material | undefined }[] {
  const src = mesh.geometry as BufferGeometry
  if (!src.getAttribute('position')) return []
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
  const keep = ['position', 'normal', 'uv', 'color', 'skinIndex', 'skinWeight']
  const base = new BufferGeometry()
  for (const k of keep) {
    const a = src.getAttribute(k)
    if (a) base.setAttribute(k, a.clone() as BufferAttribute)
  }
  if (src.index) base.setIndex(src.index.clone())
  const map = (mats[0] as { map?: Texture | null } | undefined)?.map
  const uv = base.getAttribute('uv')
  if (uv && map && (map.offset.x || map.offset.y || map.repeat.x !== 1 || map.repeat.y !== 1 || map.rotation)) {
    // Texture offsets and repeats become plain UVs, which is all sxpaint keeps.
    map.updateMatrix()
    const t = new Matrix3().copy(map.matrix)
    const v = new Vector3()
    for (let i = 0; i < uv.count; i++) {
      v.set(uv.getX(i), uv.getY(i), 1).applyMatrix3(t)
      uv.setXY(i, v.x, v.y)
    }
  }
  if (!base.getAttribute('normal')) base.computeVertexNormals()
  // Morph targets ride along as attributes of their own, each a whole shape.
  const morphs = src.morphAttributes.position ?? []
  const nm = new Matrix3().getNormalMatrix(matrix)
  morphs.slice(0, MAX_KEYS).forEach((d, i) => {
    const mixed = (from: string, delta: BufferAttribute | undefined): BufferAttribute => {
      const a = base.getAttribute(from)
      const out = new Float32Array(a.count * 3)
      const rel = src.morphTargetsRelative
      for (let v = 0; v < a.count; v++) for (let c = 0; c < 3; c++) out[v * 3 + c] = delta ? delta.getComponent(v, c) + (rel ? a.getComponent(v, c) : 0) : a.getComponent(v, c)
      return new BufferAttribute(out, 3)
    }
    base.setAttribute(`keyP${i}`, mixed('position', d as BufferAttribute).applyMatrix4(matrix))
    base.setAttribute(`keyN${i}`, mixed('normal', src.morphAttributes.normal?.[i] as BufferAttribute | undefined).applyNormalMatrix(nm))
    keep.push(`keyP${i}`, `keyN${i}`)
  })
  base.applyMatrix4(matrix)
  if (matrix.determinant() < 0) {
    // A mirrored node turns its triangles inside out; turn them back.
    const idx = base.index
    if (idx) {
      for (let i = 0; i + 2 < idx.count; i += 3) {
        const b = idx.getX(i + 1)
        idx.setX(i + 1, idx.getX(i + 2))
        idx.setX(i + 2, b)
      }
    } else {
      for (const k of keep) {
        const a = base.getAttribute(k) as BufferAttribute | undefined
        if (!a) continue
        for (let i = 0; i + 2 < a.count; i += 3) {
          for (let c = 0; c < a.itemSize; c++) {
            const t = a.getComponent(i + 1, c)
            a.setComponent(i + 1, c, a.getComponent(i + 2, c))
            a.setComponent(i + 2, c, t)
          }
        }
      }
    }
  }
  if (!src.groups.length || mats.length === 1) return [{ geometry: base, material: mats[0] }]
  // Several materials: one piece per material group.
  const out: { geometry: BufferGeometry; material: Material | undefined }[] = []
  const indexed = base.index ? base : null
  const flat = indexed ? null : base
  for (const g of src.groups) {
    const piece = new BufferGeometry()
    if (indexed) {
      for (const k of keep) {
        const a = base.getAttribute(k)
        if (a) piece.setAttribute(k, a)
      }
      const idx = indexed.index!
      const arr = new Uint32Array(Math.max(0, Math.min(g.count, idx.count - g.start)))
      for (let i = 0; i < arr.length; i++) arr[i] = idx.getX(g.start + i)
      piece.setIndex(new BufferAttribute(arr, 1))
    } else {
      for (const k of keep) {
        const a = flat!.getAttribute(k) as BufferAttribute | undefined
        if (!a) continue
        const arr = (a.array as Float32Array).slice(g.start * a.itemSize, (g.start + g.count) * a.itemSize)
        piece.setAttribute(k, new BufferAttribute(arr, a.itemSize, a.normalized))
      }
    }
    out.push({ geometry: piece, material: mats[g.materialIndex ?? 0] })
  }
  return out
}

function collectParts(root: Object3D, plain: boolean, warnings: string[], sk: FileSkeleton | null): Part[] {
  root.updateMatrixWorld(true)
  const parts: Part[] = []
  const looks = new Map<Material, Look>()
  let skippedLines = 0, instancesCut = 0
  const lookFor = (mat: Material | undefined): Look => {
    if (!mat) return lookOf(undefined)
    let l = looks.get(mat)
    if (!l) looks.set(mat, (l = lookOf(mat)))
    return l
  }
  root.traverse((node) => {
    if (!node.visible) return
    if ((node as { isLine?: boolean; isPoints?: boolean }).isLine || (node as { isPoints?: boolean }).isPoints) {
      skippedLines++
      return
    }
    if (!(node as Mesh).isMesh) return
    const mesh = node as Mesh
    const part = mesh.geometry.userData[PART_KEY]
    const named = ((typeof part === 'string' && part) || mesh.name || mesh.parent?.name || 'Part').slice(0, 60)
    const matrices: Matrix4[] = []
    if ((mesh as InstancedMesh).isInstancedMesh) {
      const im = mesh as InstancedMesh
      const n = Math.min(im.count, Math.max(500, Math.floor(MAX_COPIED / Math.max(1, (mesh.geometry.index?.count ?? mesh.geometry.getAttribute('position').count) / 3))))
      instancesCut += im.count - n
      for (let i = 0; i < n; i++) {
        const m = new Matrix4()
        im.getMatrixAt(i, m)
        matrices.push(new Matrix4().multiplyMatrices(mesh.matrixWorld, m))
      }
    } else matrices.push(mesh.matrixWorld)
    // With a skeleton, parts come in as they are in its bind pose; the pose is the rig's.
    const skinned = sk && (mesh as SkinnedMesh).isSkinnedMesh && (mesh as SkinnedMesh).skeleton?.bones.length ? (mesh as SkinnedMesh) : null
    const ride = sk && !skinned && matrices.length === 1 ? rideOn(sk, mesh) : null
    if (skinned) matrices[0] = skinnedMatrix(sk!, skinned)
    else if (ride) matrices[0] = ride.matrix
    const names = Object.entries(mesh.morphTargetDictionary ?? {}).reduce<string[]>((a, [n, i]) => ((a[i] = n), a), [])
    const targets = mesh.geometry.morphAttributes.position?.length ?? 0
    if (targets > MAX_KEYS) warnings.push(`${named}: ${targets - MAX_KEYS} shape keys past the first ${MAX_KEYS} left out`)
    for (const matrix of matrices) {
      for (const piece of bakedPieces(mesh, matrix)) {
        const look = { ...lookFor(piece.material) }
        if (!(piece.material as { vertexColors?: boolean } | undefined)?.vertexColors && !plain) piece.geometry.deleteAttribute('color')
        if (piece.geometry.getAttribute('color')) look.color = look.map ? look.color : '#ffffff'
        const g = piece.geometry
        const count = g.getAttribute('position').count
        const part: Part = { name: named, geometry: g, look }
        if (skinned || ride) {
          const si = g.getAttribute('skinIndex'), sw = g.getAttribute('skinWeight')
          part.weights = partWeights(sk!, skinned, ride?.joint ?? 0, count, si && sw ? { index: (i, k) => si.getComponent(i, k), weight: (i, k) => sw.getComponent(i, k) } : null)
        }
        g.deleteAttribute('skinIndex')
        g.deleteAttribute('skinWeight')
        const keys: NonNullable<Part['keys']> = []
        for (let i = 0; g.getAttribute(`keyP${i}`); i++) {
          keys.push({ name: (names[i] ?? `Key ${i + 1}`).slice(0, 60), value: Math.max(-1, Math.min(2, mesh.morphTargetInfluences?.[i] ?? 0)), positions: g.getAttribute(`keyP${i}`) as BufferAttribute, normals: g.getAttribute(`keyN${i}`) as BufferAttribute })
          g.deleteAttribute(`keyP${i}`)
          g.deleteAttribute(`keyN${i}`)
        }
        if (keys.length) part.keys = keys
        parts.push(part)
      }
    }
  })
  if (skippedLines) warnings.push(`${skippedLines} line or point object${skippedLines === 1 ? '' : 's'} left out (only surfaces come in)`)
  if (instancesCut) warnings.push(`${instancesCut} repeated copies left out: there are too many to write out`)
  return parts
}

/** Joins parts that look alike, so a model of thousands of pieces stays a handful of objects. */
function mergeAlike(parts: Part[]): Part[] {
  const byLook = new Map<string, Part[]>()
  for (const p of parts) {
    const sig = `${lookKey(p.look)}|${['uv', 'color'].map((k) => (p.geometry.getAttribute(k) ? k : '')).join()}`
    const list = byLook.get(sig) ?? []
    list.push(p)
    byLook.set(sig, list)
  }
  const out: Part[] = []
  for (const list of byLook.values()) {
    if (list.length === 1) {
      out.push(list[0])
      continue
    }
    const geos = list.map((p) => (p.geometry.index ? p.geometry.toNonIndexed() : p.geometry))
    const merged = mergeGeometries(geos, false)
    if (merged) out.push({ name: list[0].name, geometry: merged, look: list[0].look })
    else out.push(...list)
  }
  return out
}

function triangles(g: BufferGeometry): number {
  return (g.index ? g.index.count : g.getAttribute('position').count) / 3
}

/** Most triangles written out for a mesh that is drawn many times. */
const MAX_COPIED = 1_000_000

/** The part's mesh fitted to a unit box, and the box it filled in model units. */
export function toAsset(g: BufferGeometry, look: Look, shapes: Part['keys'] = []): { asset: MeshAsset; box: Box3; keys: { name: string; value: number; asset: MeshAsset }[] } {
  g.computeBoundingBox()
  const box = g.boundingBox!.clone()
  const size = box.getSize(new Vector3())
  const center = box.getCenter(new Vector3())
  const longest = Math.max(size.x, size.y, size.z) || 1
  // A flat part keeps a sliver of thickness, so it scales like a solid one.
  const dims = new Vector3(Math.max(size.x, longest * 0.002), Math.max(size.y, longest * 0.002), Math.max(size.z, longest * 0.002))
  const pos = g.getAttribute('position')
  const nor = g.getAttribute('normal')
  type Points = { count: number; getX(i: number): number; getY(i: number): number; getZ(i: number): number }
  const fit = (pos: Points, nor: Points): { positions: Float32Array; normals: Float32Array } => {
    const positions = new Float32Array(pos.count * 3)
    const normals = new Float32Array(pos.count * 3)
    for (let i = 0; i < pos.count; i++) {
      positions[i * 3] = (pos.getX(i) - center.x) / dims.x
      positions[i * 3 + 1] = (pos.getY(i) - center.y) / dims.y
      positions[i * 3 + 2] = (pos.getZ(i) - center.z) / dims.z
      // Squashing positions stretches normals the other way.
      const nx = nor.getX(i) * dims.x, ny = nor.getY(i) * dims.y, nz = nor.getZ(i) * dims.z
      const len = Math.hypot(nx, ny, nz) || 1
      normals[i * 3] = nx / len
      normals[i * 3 + 1] = ny / len
      normals[i * 3 + 2] = nz / len
    }
    return { positions, normals }
  }
  const { positions, normals } = fit(pos, nor)
  const uvAttr = g.getAttribute('uv')
  const colAttr = g.getAttribute('color')
  let colors: Float32Array | undefined
  if (colAttr) {
    colors = new Float32Array(pos.count * 3)
    for (let i = 0; i < pos.count; i++) {
      colors[i * 3] = colAttr.getX(i)
      colors[i * 3 + 1] = colAttr.getY(i)
      colors[i * 3 + 2] = colAttr.getZ(i)
    }
  }
  const asset: MeshAsset = {
    positions,
    normals,
    ...(uvAttr ? { uvs: Float32Array.from({ length: uvAttr.count * 2 }, (_, k) => (k % 2 ? uvAttr.getY(k >> 1) : uvAttr.getX(k >> 1))) } : {}),
    ...(colors ? { colors } : {}),
    ...(g.index ? { indices: Uint32Array.from(g.index.array as ArrayLike<number>) } : {}),
    ...(uvAttr && look.map ? { map: look.map } : {}),
    ...(uvAttr && look.normalMap ? { normalMap: look.normalMap, ...(look.normalScale ? { normalScale: look.normalScale } : {}) } : {}),
    ...(uvAttr && look.ormMap ? { ormMap: look.ormMap, ...(look.occlusion ? { occlusion: true } : {}) } : {})
  }
  const keys = shapes.map((k) => ({ name: k.name, value: k.value, asset: { ...fit(k.positions, k.normals), ...(asset.indices ? { indices: asset.indices } : {}) } }))
  return { asset, keys, box: new Box3(center.clone().sub(dims.clone().multiplyScalar(0.5)), center.clone().add(dims.clone().multiplyScalar(0.5))) }
}

// ── Into the scene ────────────────────────────────────────────────────────

export interface ImportSpec {
  /** A model file on disk. */
  path?: string
  /** Or its bytes, with `name` for the format. */
  bytes?: Uint8Array
  name?: string
  /** Centre, doc pixels. Default the middle of the view. */
  x?: number
  y?: number
  z?: number
  /** Longest side, pixels. Default 60% of the canvas's shorter side. */
  size?: number
  /** Pixels per model unit instead of `size` (glTF units are metres). */
  scale?: number
  /** Merge parts that look alike: true, false, or auto (default) past 96 parts. */
  merge?: boolean
  /** Replace every part's colour and finish. */
  color?: string
  finish?: Finish
  /** Objects and groups the model takes the place of, in the same undo step. */
  replace?: string[]
}

export interface ImportResult {
  id: string
  kind: 'object' | 'group'
  name: string
  parts: number
  triangles: number
  /** Doc pixels per model unit it came in at. */
  scale: number
  size: { w: number; h: number; d: number }
  /** The rig made from the file's skeleton (the group itself), and the actions from its animations. */
  rig?: { id: string; bones: number; skinned: number }
  actions?: string[]
  shape_keys?: number
  warnings: string[]
  via?: string
}

/** A file Blender can read, turned into GLB bytes. */
async function throughBlender(path: string | undefined, bytes: Uint8Array | undefined, ext: string): Promise<{ bytes: Uint8Array; via: string }> {
  const api = window.sxpaint
  if (!api?.blenderRun) throw new Error('Blender is not available here.')
  const info = await api.blenderInfo()
  if (!info) throw new Error(`.${ext} files open through Blender, and Blender isn't installed. Install it from blender.org, or export the model as GLB or FBX.`)
  const res = await api.blenderRun({ op: 'convert', inputPath: path, inputData: path ? undefined : bytes, inputExt: `.${ext}`, outputExt: '.glb' })
  return { bytes: res.data!, via: `Blender ${info.version}` }
}

export async function importModel(spec: ImportSpec, target?: SceneLayer | null): Promise<ImportResult> {
  let bytes = spec.bytes
  let name = spec.name ?? (spec.path ? spec.path.split(/[\\/]/).pop()! : 'model.glb')
  if (!bytes) {
    if (!spec.path) throw new Error('Give path: the model file to import.')
    const f = await window.sxpaint?.readFile(spec.path)
    if (!f) throw new Error(`Couldn't read ${spec.path}. Check that the file exists.`)
    bytes = f.data
    name = f.name
  }
  let ext = modelExtension(name)
  let via: string | undefined
  let loadName = name
  let loadPath = spec.path
  if (BLENDER_MODEL_EXTENSIONS.includes(ext)) {
    const got = await throughBlender(spec.path, bytes, ext)
    bytes = got.bytes
    via = got.via
    loadName = 'model.glb'
    loadPath = undefined
    ext = 'glb'
  }
  if (!MODEL_EXTENSIONS.includes(ext)) throw new Error(`sxpaint can't import .${ext || '?'} files. It reads ${[...MODEL_EXTENSIONS, ...BLENDER_MODEL_EXTENSIONS].map((e) => `.${e}`).join(', ')}.`)

  const loaded = await loadModel(bytes, loadName, loadPath)
  const warnings = [...loaded.warnings]
  const sk = readSkeleton(loaded.root)
  let parts = collectParts(loaded.root, loaded.plain, warnings, sk)
  if (!parts.length) throw new Error(`${name} has no surfaces to import${warnings.length ? ` (${warnings.join('; ')})` : ''}.`)
  const tris = parts.reduce((n, p) => n + triangles(p.geometry), 0)
  if (tris > MAX_TRIANGLES) throw new Error(`${name} has ${Math.round(tris / 1e3)}k triangles; sxpaint takes up to ${MAX_TRIANGLES / 1e6}M. Reduce it first (blender_process with a decimate step).`)
  const before = parts.length
  if (!sk && !parts.some((p) => p.keys) && (spec.merge === true || (spec.merge !== false && parts.length > MERGE_ABOVE))) {
    parts = mergeAlike(parts)
    if (parts.length < before) warnings.push(`${before} parts that look alike were merged into ${parts.length}`)
  }

  const fitted = parts.map((p) => ({ part: p, ...toAsset(p.geometry, p.look, p.keys) }))
  const whole = new Box3()
  for (const f of fitted) whole.union(f.box)
  const wsize = whole.getSize(new Vector3())
  const wcenter = whole.getCenter(new Vector3())
  const longest = Math.max(wsize.x, wsize.y, wsize.z) || 1
  const fit = typeof spec.size === 'number' && spec.size > 0 ? spec.size : 0.6 * Math.min(editor.width, editor.height)
  const s = typeof spec.scale === 'number' && spec.scale > 0 ? spec.scale : fit / longest
  const at = { x: spec.x ?? visibleCenter().x, y: spec.y ?? visibleCenter().y, z: spec.z ?? 0 }
  const base = name.replace(/\.[^.]+$/, '').slice(0, 60) || 'Model'

  const objs: ObjectData[] = fitted.map(({ part, asset, box, keys }, i) => {
    const c = box.getCenter(new Vector3()).sub(wcenter).multiplyScalar(s)
    const d = box.getSize(new Vector3()).multiplyScalar(s)
    const look = part.look
    const material = look.material && inPixels(look.material, s)
    return {
      id: newId(),
      name: fitted.length === 1 ? base : `${part.name || base} ${i + 1}`.trim(),
      shape: 'mesh',
      mesh: addMesh(asset),
      // World y is up, document y is down; z is toward the viewer in both.
      position: { x: at.x + c.x, y: at.y - c.y, z: at.z + c.z },
      rotation: { x: 0, y: 0, z: 0 },
      size: { w: Math.max(0.5, d.x), h: Math.max(0.5, d.y), d: Math.max(0.5, d.z) },
      color: spec.color ?? look.color,
      finish: spec.finish ?? look.finish,
      ...(spec.finish ? {} : material ? { material } : {}),
      ...(look.opacity !== undefined ? { opacity: look.opacity } : {}),
      ...(look.glow !== undefined ? { glow: look.glow } : {}),
      ...(keys.length ? { shapeKeys: keys.map((k) => ({ id: newId('sk'), name: k.name, mesh: addMesh(k.asset), value: round3(k.value) })) } : {})
    }
  })

  const scene = target ?? ensureScene()
  let result!: ImportResult
  // The skeleton in the scene's space, and its clips.
  let bones: BoneData[] | null = null
  let actions: ReturnType<typeof skeletonActions>['actions'] = []
  if (sk) {
    const to = (x: number, y: number, z: number): Vector3 => scene.docToWorld(x, y, z)
    const place: Placement = { s, offset: to(at.x, at.y, at.z).divideScalar(s).sub(wcenter) }
    bones = skeletonBones(sk, place, (v) => scene.worldToDocPoint(v), to)
    const now = poseReader(sk, bones, place, to)()
    if (loaded.clips.length) {
      const got = skeletonActions(loaded.root, loaded.clips, sk, bones, place, to)
      actions = got.actions
      if (got.other) warnings.push(`${got.other} animation${got.other === 1 ? '' : 's'} that move no bone left out`)
      if (got.cut) warnings.push('animations longer than 120 s were cut there')
      if (loaded.clips.some((c) => c.tracks.some((t) => t.name.includes('morphTargetInfluences')))) warnings.push('shape key animation left out (the keys themselves came in)')
    }
    bones = bones.map((b, i) => (isPosed(now[i]) ? { ...b, pose: { rotation: { x: now[i].rotation_x, y: now[i].rotation_y, z: now[i].rotation_z }, position: { x: now[i].x, y: now[i].y, z: now[i].z }, scale: now[i].scale } } : b))
  } else if (loaded.clips.length) warnings.push(`${loaded.clips.length} animation${loaded.clips.length === 1 ? '' : 's'} left out (there is no skeleton; the model comes in posed as saved)`)
  const label = spec.replace?.length ? `Change ${base} in Blender` : `Import ${name}`
  await editor.bundle(label, () => sceneEdit(scene, label, () => {
    for (const id of spec.replace ?? []) scene.removeNode(id)
    objs.forEach((o) => scene.addObject(o))
    const out = { name: base, parts: objs.length, triangles: Math.round(tris), scale: round3(s), size: { w: Math.round(wsize.x * s), h: Math.round(wsize.y * s), d: Math.round(wsize.z * s) }, warnings, ...(via ? { via } : {}) }
    if (objs.length === 1 && !bones) result = { id: objs[0].id, kind: 'object', ...out }
    else result = { id: scene.makeGroup(objs.map((o) => o.id), base).id, kind: 'group', ...out }
    if (bones) {
      const rig = result.id
      scene.updateGroup(rig, { bones })
      const ids = bones.map((b) => b.id)
      let skinned = 0
      fitted.forEach(({ part }, i) => {
        if (!part.weights) return
        skinned++
        scene.updateObject(objs[i].id, { skin: { rig, bones: ids, weights: addData(part.weights), count: part.weights.length / 8 } })
      })
      result.rig = { id: rig, bones: ids.length, skinned }
      if (actions.length) result.actions = addActions(actions).map((a) => a.name)
    }
    const shapes = objs.reduce((n, o) => n + (o.shapeKeys?.length ?? 0), 0)
    if (shapes) result.shape_keys = shapes
  }))
  selectNode(result.id)
  scene.render()
  for (const f of fitted) f.part.geometry.dispose()
  return result
}
