// Writes a 3D layer (or some of its objects) as a model file: GLB/glTF (with
// meshopt compression and WebP textures, or Draco through Blender), STL and
// 3MF for printing, OBJ + MTL, PLY with colours, USDZ for AR on iPhone, and
// FBX, .blend, Alembic and USD through Blender when it is installed.

import { Box3, BufferAttribute, Color, FrontSide, Group, type InstancedMesh, Matrix3, Mesh, Vector3, BufferGeometry, type AnimationClip, type InterleavedBufferAttribute, type Material, type MeshPhysicalMaterial, type MeshStandardMaterial, type Object3D, type SkinnedMesh } from 'three'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import { STLExporter } from 'three/examples/jsm/exporters/STLExporter.js'
import { PLYExporter } from 'three/examples/jsm/exporters/PLYExporter.js'
import { USDZExporter } from 'three/examples/jsm/exporters/USDZExporter.js'
import { strToU8, zipSync } from 'three/examples/jsm/libs/fflate.module.js'
import type { ExportGlass, SceneLayer } from './scene-layer'
import { combinePlugin } from './gltf-combine'
import { compactPoints, cutTo, lodChain, MANY_SHARE, pick, piecesOf, shareBudget, sizeCare, simplifierReady, weldSurface } from './simplify-lod'
import { hasSkeleton, skeletalGroup, type SkeletonInfo, type SkeletonSpec } from './skeleton-export'

export const EXPORT_FORMATS = ['glb', 'gltf', 'stl', 'obj', 'ply', '3mf', 'usdz', 'fbx', 'blend', 'abc', 'usdc'] as const
export type ModelFormat = (typeof EXPORT_FORMATS)[number]
/** Formats that can hold bones, weights and animations. */
export const SKELETON_FORMATS: ModelFormat[] = ['glb', 'gltf', 'fbx', 'blend']
/** Written by Blender, from a GLB. */
const BLENDER_FORMATS: ModelFormat[] = ['fbx', 'blend', 'abc', 'usdc']

export const FORMAT_LABELS: Record<ModelFormat, string> = {
  glb: 'glTF binary (GLB)',
  gltf: 'glTF (text, embedded)',
  stl: 'STL (3D printing)',
  obj: 'OBJ + MTL',
  ply: 'PLY (with colours)',
  '3mf': '3MF (3D printing, with colours)',
  usdz: 'USDZ (AR on iPhone)',
  fbx: 'FBX (through Blender)',
  blend: 'Blender file (through Blender)',
  abc: 'Alembic (through Blender)',
  usdc: 'USD (through Blender)'
}

export interface ExportSpec {
  format: ModelFormat
  /** Objects and groups to write; default everything shown on the layer. */
  objects?: string[]
  /** GLB: 'meshopt' (smaller, for the web), 'draco' (through Blender), or none. */
  compress?: 'none' | 'meshopt' | 'draco'
  /** GLB: re-encode pictures as WebP. */
  webp?: boolean
  /** Length of the longest side in millimetres (STL and 3MF default 100). */
  sizeMm?: number
  /** Model units per document pixel, instead of the default 1 cm per pixel. */
  unitsPerPixel?: number
  /**
   * Rigged characters (GLB, glTF, FBX, .blend): bones, weights, shape keys and
   * animations, in the bind pose. On by default when there is a rig; false
   * writes plain meshes posed as they look now.
   */
  skeleton?: boolean | SkeletonSpec
  /** GLB, glTF: copies made by geometry nodes as one mesh drawn many times (EXT_mesh_gpu_instancing, the default), or every copy written out for apps that can't read that. */
  copies?: 'instances' | 'meshes'
  /** Share of the triangles to keep, for a level of detail. */
  share?: number
}

export interface ExportedModel {
  format: ModelFormat
  /** The main file. */
  bytes: Uint8Array
  /** Files that go beside it (the OBJ's .mtl), by extension. */
  extra?: { ext: string; bytes: Uint8Array }[]
  objects: number
  triangles: number
  /** Longest side of what was written, in its own units, and the units. */
  size: number
  units: string
  via?: string
  skeleton?: SkeletonInfo
}

function triangleCount(g: Object3D): number {
  let n = 0
  g.traverse((c) => {
    const geo = (c as Mesh).geometry as BufferGeometry | undefined
    if ((c as Mesh).isMesh && geo) n += ((geo.index ? geo.index.count : geo.getAttribute('position').count) / 3) * ((c as InstancedMesh).isInstancedMesh ? (c as InstancedMesh).count : 1)
  })
  return Math.round(n)
}

export function meshesOf(g: Object3D): Mesh[] {
  const out: Mesh[] = []
  g.traverse((c) => {
    if ((c as Mesh).isMesh) out.push(c as Mesh)
  })
  return out
}

export function disposeGroup(g: Object3D): void {
  g.traverse((c) => ((c as { material?: Material }).material as Material | undefined)?.dispose())
}

/** The layer as meshes at the scale the format wants. */
export function exportRoot(scene: SceneLayer, spec: ExportSpec): { root: Group; units: string; size: number } {
  const only = spec.objects?.length ? new Set(spec.objects) : undefined
  if (only) for (const id of only) if (!scene.hasNode(id)) throw new Error(`There is no object or group "${id}" on this 3D layer.`)
  const print = spec.format === 'stl' || spec.format === '3mf'
  const root = scene.exportGroup(only, print, (spec.format === 'glb' || spec.format === 'gltf') && spec.compress !== 'draco' && spec.copies !== 'meshes')
  if (!meshesOf(root).length) {
    disposeGroup(root)
    throw new Error('There is nothing shown to export. Show the objects, or pick others.')
  }
  // Measured at one unit per document pixel: the longest side decides a print's size.
  root.scale.setScalar(1)
  root.updateMatrixWorld(true)
  const box = new Box3().setFromObject(root).getSize(new Vector3())
  const longestPx = Math.max(box.x, box.y, box.z) || 1
  let k: number, units: string
  if (print || spec.sizeMm) {
    const mm = spec.sizeMm && spec.sizeMm > 0 ? spec.sizeMm : 100
    k = mm / longestPx
    units = 'mm'
  } else {
    k = spec.unitsPerPixel && spec.unitsPerPixel > 0 ? spec.unitsPerPixel : 0.01
    units = spec.unitsPerPixel ? 'units' : 'm'
  }
  root.scale.setScalar(k)
  if (print) {
    // Printers want the model standing on the bed (z up) with nothing below zero.
    root.rotation.x = Math.PI / 2
    root.updateMatrixWorld(true)
    root.position.z = -new Box3().setFromObject(root).min.z
  }
  root.updateMatrixWorld(true)
  return { root, units, size: Math.round(longestPx * k * 100) / 100 }
}

/** The exporter writes a skin for every mesh; engines want the meshes of one skeleton to share one. */
function shareSkins(writer: unknown): Record<string, never> {
  const w = writer as { json: { nodes: { skin?: number }[] }; nodeMap: Map<Object3D, number>; processSkin(o: SkinnedMesh): number | null }
  const made = new Map<unknown, number>()
  const plain = w.processSkin.bind(w)
  w.processSkin = (o) => {
    const known = made.get(o.skeleton)
    if (known !== undefined) return (w.json.nodes[w.nodeMap.get(o)!].skin = known)
    const i = plain(o)
    if (i !== null) made.set(o.skeleton, i)
    return i
  }
  return {}
}

/**
 * Turns the view's stand-in for glass into the real thing, at the scale of the file, and puts a
 * cloth's sheen strength into its colour (glTF has no strength, and the writer would drop it).
 */
function fileLooks(root: Group): void {
  root.updateMatrixWorld(true)
  const k = root.scale.x
  for (const mesh of meshesOf(root)) {
    const m = mesh.material as MeshPhysicalMaterial
    if (m.sheen > 0 && m.sheen < 1) {
      m.sheenColor.multiplyScalar(m.sheen)
      m.sheen = 1
    }
    const g = m.userData?.sxGlass as ExportGlass | undefined
    if (!g) continue
    m.userData = { ...m.userData }
    delete m.userData.sxGlass
    m.transmission = g.transmission
    m.ior = g.ior
    m.thickness = g.thickness * k
    if (g.thickness > 0 && Number.isFinite(g.distance) && g.distance > 0) {
      m.attenuationColor = new Color(g.color)
      m.attenuationDistance = g.distance * k
    }
    m.opacity = g.opacity
    m.transparent = g.opacity < 0.999
    m.side = FrontSide
    m.depthWrite = true
  }
}

async function glb(root: Group, binary = true, animations: AnimationClip[] = [], combine = false): Promise<Uint8Array> {
  fileLooks(root)
  const exporter = new GLTFExporter()
  exporter.register(shareSkins as never)
  if (combine) exporter.register(combinePlugin(animations) as never)
  const out = await exporter.parseAsync(root, { binary, onlyVisible: true, animations })
  if (out instanceof ArrayBuffer) return new Uint8Array(out)
  return new TextEncoder().encode(JSON.stringify(out))
}

/**
 * Meshopt compression and WebP pictures with glTF-Transform's core and
 * extensions. (Its functions package compiles code from strings at load,
 * which the app's content security policy forbids.)
 */
async function compressGlb(bytes: Uint8Array, meshopt: boolean, webp: boolean): Promise<Uint8Array> {
  const [{ WebIO }, { ALL_EXTENSIONS, EXTMeshoptCompression, EXTTextureWebP }, { MeshoptEncoder }] = await Promise.all([
    import('@gltf-transform/core'),
    import('@gltf-transform/extensions'),
    import('meshoptimizer')
  ])
  await MeshoptEncoder.ready
  const io = new WebIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder })
  const doc = await io.readBinary(bytes)
  if (webp) {
    doc.createExtension(EXTTextureWebP).setRequired(true)
    for (const tex of doc.getRoot().listTextures()) {
      const img = tex.getImage()
      if (!img || tex.getMimeType() === 'image/webp') continue
      const bmp = await createImageBitmap(new Blob([img as BlobPart], { type: tex.getMimeType() }))
      const c = new OffscreenCanvas(bmp.width, bmp.height)
      c.getContext('2d')!.drawImage(bmp, 0, 0)
      bmp.close()
      const blob = await c.convertToBlob({ type: 'image/webp', quality: 0.9 })
      tex.setImage(new Uint8Array(await blob.arrayBuffer())).setMimeType('image/webp')
      const uri = tex.getURI()
      if (uri) tex.setURI(uri.replace(/\.(png|jpe?g)$/i, '.webp'))
    }
  }
  if (meshopt) doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER })
  return io.writeBinary(doc)
}

const fmt = (v: number): string => (Math.abs(v) < 1e-9 ? '0' : Number(v.toFixed(6)).toString())

/** OBJ with one material per object, and its MTL. */
function objFiles(root: Group, stem: string): { obj: string; mtl: string } {
  const lines = ['# sxpaint', `mtllib ${stem}.mtl`]
  const mtl: string[] = ['# sxpaint']
  let vBase = 1, tBase = 1, nBase = 1
  const nm = new Matrix3()
  const v = new Vector3()
  meshesOf(root).forEach((m, i) => {
    const geo = m.geometry as BufferGeometry
    const pos = geo.getAttribute('position'), nor = geo.getAttribute('normal'), uv = geo.getAttribute('uv')
    nm.getNormalMatrix(m.matrixWorld)
    const name = (m.name || `Object ${i + 1}`).replace(/\s+/g, '_')
    const matName = `${name}_mat`
    lines.push(`o ${name}`)
    for (let j = 0; j < pos.count; j++) {
      v.fromBufferAttribute(pos, j).applyMatrix4(m.matrixWorld)
      lines.push(`v ${fmt(v.x)} ${fmt(v.y)} ${fmt(v.z)}`)
    }
    if (uv) for (let j = 0; j < uv.count; j++) lines.push(`vt ${fmt(uv.getX(j))} ${fmt(1 - uv.getY(j))}`)
    if (nor) {
      for (let j = 0; j < nor.count; j++) {
        v.fromBufferAttribute(nor, j).applyMatrix3(nm).normalize()
        lines.push(`vn ${fmt(v.x)} ${fmt(v.y)} ${fmt(v.z)}`)
      }
    }
    lines.push(`usemtl ${matName}`)
    const idx = geo.index
    const count = idx ? idx.count : pos.count
    const at = (k: number): number => (idx ? idx.getX(k) : k)
    const flip = m.matrixWorld.determinant() < 0
    for (let k = 0; k + 2 < count; k += 3) {
      const tri = flip ? [at(k), at(k + 2), at(k + 1)] : [at(k), at(k + 1), at(k + 2)]
      lines.push(`f ${tri.map((t) => `${t + vBase}/${uv ? t + tBase : ''}/${nor ? t + nBase : ''}`).join(' ')}`)
    }
    vBase += pos.count
    if (uv) tBase += uv.count
    if (nor) nBase += nor.count
    const mat = m.material as Material & { color?: Color; roughness?: number; metalness?: number; opacity: number }
    const c = (mat.color ?? new Color('#cccccc')).clone().convertLinearToSRGB()
    const rough = mat.roughness ?? 0.5
    mtl.push(`newmtl ${matName}`, `Kd ${fmt(c.r)} ${fmt(c.g)} ${fmt(c.b)}`, `Ks ${fmt(0.5 * (1 - rough))} ${fmt(0.5 * (1 - rough))} ${fmt(0.5 * (1 - rough))}`, `Ns ${fmt(Math.max(1, 2 / Math.max(0.01, rough * rough) - 2))}`, `d ${fmt(mat.opacity ?? 1)}`, `Pr ${fmt(rough)}`, `Pm ${fmt(mat.metalness ?? 0)}`, '')
  })
  return { obj: lines.join('\n') + '\n', mtl: mtl.join('\n') }
}

/** Every mesh painted with its material's colour as vertex colours (PLY has no materials). */
function bakeColours(root: Group): void {
  for (const m of meshesOf(root)) {
    const geo = (m.geometry as BufferGeometry).clone()
    if (!geo.getAttribute('color')) {
      const c = (m.material as { color?: Color }).color ?? new Color('#cccccc')
      const n = geo.getAttribute('position').count
      const arr = new Float32Array(n * 3)
      for (let i = 0; i < n; i++) arr.set([c.r, c.g, c.b], i * 3)
      geo.setAttribute('color', new BufferAttribute(arr, 3))
    }
    m.geometry = geo
  }
}

function xmlEscape(s: string): string {
  return s.replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[ch]!)
}

/** A 3MF package: one object per mesh, in millimetres, each with its colour. */
function threeMf(root: Group): Uint8Array {
  const meshes = meshesOf(root)
  const colours = meshes.map((m) => `#${((m.material as { color?: Color }).color ?? new Color('#cccccc')).getHexString().toUpperCase()}FF`)
  const v = new Vector3()
  const objects: string[] = []
  meshes.forEach((m, i) => {
    const geo = m.geometry as BufferGeometry
    const pos = geo.getAttribute('position')
    const verts: string[] = []
    for (let j = 0; j < pos.count; j++) {
      v.fromBufferAttribute(pos, j).applyMatrix4(m.matrixWorld)
      verts.push(`<vertex x="${fmt(v.x)}" y="${fmt(v.y)}" z="${fmt(v.z)}"/>`)
    }
    const idx = geo.index
    const count = idx ? idx.count : pos.count
    const at = (k: number): number => (idx ? idx.getX(k) : k)
    const flip = m.matrixWorld.determinant() < 0
    const tris: string[] = []
    for (let k = 0; k + 2 < count; k += 3) {
      const [a, b, c] = flip ? [at(k), at(k + 2), at(k + 1)] : [at(k), at(k + 1), at(k + 2)]
      if (a !== b && b !== c && a !== c) tris.push(`<triangle v1="${a}" v2="${b}" v3="${c}"/>`)
    }
    objects.push(`<object id="${i + 2}" name="${xmlEscape(m.name || `Object ${i + 1}`)}" type="model" pid="1" pindex="${i}"><mesh><vertices>${verts.join('')}</vertices><triangles>${tris.join('')}</triangles></mesh></object>`)
  })
  const model = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
<metadata name="Application">sxpaint</metadata>
<resources><basematerials id="1">${colours.map((c, i) => `<base name="Colour ${i + 1}" displaycolor="${c}"/>`).join('')}</basematerials>${objects.join('\n')}</resources>
<build>${meshes.map((_, i) => `<item objectid="${i + 2}"/>`).join('')}</build>
</model>`
  return zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/3dmodel.model': strToU8(model)
  })
}

export async function exportModel(scene: SceneLayer, spec: ExportSpec, stem = 'model'): Promise<ExportedModel> {
  if (!EXPORT_FORMATS.includes(spec.format)) throw new Error(`format must be one of ${EXPORT_FORMATS.join(', ')}.`)
  if (scene.objects.length === 0) throw new Error('This 3D layer has no objects to export.')
  await scene.shapesReady()
  const rigged = skeletalRoot(scene, spec)
  const { root, units, size } = rigged ?? exportRoot(scene, spec)
  const clips = rigged?.clips ?? []
  if (spec.share !== undefined) await lightenGroup(root, spec.share)
  const combine = !!rigged && !(typeof spec.skeleton === 'object' && spec.skeleton.combine === false)
  const objects = meshesOf(root).length
  const triangles = triangleCount(root)
  const base = { format: spec.format, objects, triangles, size, units, ...(rigged ? { skeleton: rigged.info } : {}) }
  try {
    switch (spec.format) {
      case 'glb': {
        let bytes = await glb(root, true, clips, combine)
        if (spec.compress === 'draco') {
          const res = await viaBlender(bytes, '.glb', { draco: true })
          return { ...base, bytes: res.bytes, via: res.via }
        }
        if (spec.compress === 'meshopt' || spec.webp) bytes = await compressGlb(bytes, spec.compress === 'meshopt', !!spec.webp)
        return { ...base, bytes }
      }
      case 'gltf':
        return { ...base, bytes: await glb(root, false, clips, combine) }
      case 'stl': {
        const out = new STLExporter().parse(root, { binary: true }) as unknown as DataView
        return { ...base, bytes: new Uint8Array(out.buffer, out.byteOffset, out.byteLength) }
      }
      case 'obj': {
        const { obj, mtl } = objFiles(root, stem)
        return { ...base, bytes: new TextEncoder().encode(obj), extra: [{ ext: 'mtl', bytes: new TextEncoder().encode(mtl) }] }
      }
      case 'ply': {
        bakeColours(root)
        const out = await new Promise<ArrayBuffer | string>((resolve) => new PLYExporter().parse(root, (r) => resolve(r as ArrayBuffer), { binary: true }))
        return { ...base, bytes: typeof out === 'string' ? new TextEncoder().encode(out) : new Uint8Array(out) }
      }
      case '3mf':
        return { ...base, bytes: threeMf(root) }
      case 'usdz': {
        const out = await new USDZExporter().parseAsync(root)
        return { ...base, bytes: out instanceof Uint8Array ? out : new Uint8Array(out as ArrayBuffer) }
      }
      default: {
        if (!BLENDER_FORMATS.includes(spec.format)) throw new Error(`Can't write .${spec.format}.`)
        const res = await viaBlender(await glb(root, true, clips), `.${spec.format}`, rigged ? { character: true, centimetres: spec.format === 'fbx', fps: (typeof spec.skeleton === 'object' && spec.skeleton.fps) || 30 } : undefined)
        return { ...base, bytes: res.bytes, via: res.via }
      }
    }
  } finally {
    disposeGroup(root)
  }
}

/** Cuts a model's meshes to a share of their triangles, for a level of detail. */
async function lightenGroup(root: Group, share: number): Promise<void> {
  await simplifierReady()
  const works = meshesOf(root).map((mesh) => {
    const g = mesh.geometry as BufferGeometry
    const m = mesh.material as MeshStandardMaterial
    const floats = (name: string): Float32Array | undefined => {
      const a = g.getAttribute(name)
      return a ? Float32Array.from({ length: a.count * a.itemSize }, (_, k) => a.getComponent((k / a.itemSize) | 0, k % a.itemSize)) : undefined
    }
    if (!g.getAttribute('normal')) g.computeVertexNormals()
    const care = { uvs: !!(g.getAttribute('uv') && (m.map || m.normalMap || m.roughnessMap)), colors: !!g.getAttribute('color') }
    const { surface, from } = weldSurface({
      positions: floats('position')!, normals: floats('normal')!,
      ...(care.uvs ? { uvs: floats('uv') } : {}), ...(care.colors ? { colors: floats('color') } : {}),
      ...(g.index ? { indices: Uint32Array.from(g.index.array as ArrayLike<number>) } : {})
    })
    const pieces = piecesOf(surface)
    return { mesh, g, care, surface, from, pieces, chain: lodChain(surface, care, pieces) }
  })
  const total = works.reduce((n, w) => n + w.chain[0].triangles, 0) * share
  const largest = Math.max(...works.map((w) => w.pieces.size))
  const each = shareBudget(works.map((w) => w.chain), total, works.map((w) => sizeCare(w.pieces, largest)), works.map((w) => (w.pieces.many && works.length > 1 ? MANY_SHARE : undefined)))
  works.forEach((w, i) => {
    const cut = cutTo(w.surface, w.chain, Math.max(4, each[i]), w.care, w.pieces)
    const thin = compactPoints(cut.indices, w.surface.positions.length / 3)
    const points = Uint32Array.from(thin.from, (v) => w.from[v])
    const some = (a: BufferAttribute | InterleavedBufferAttribute): BufferAttribute => {
      const Kind = a.array.constructor as new (n: number) => Float32Array
      const out = new BufferAttribute(new Kind(points.length * a.itemSize), a.itemSize, a.normalized)
      for (let k = 0; k < points.length; k++) for (let c = 0; c < a.itemSize; c++) out.setComponent(k, c, a.getComponent(points[k], c))
      out.name = a.name
      return out
    }
    const light = new BufferGeometry()
    for (const [name, a] of Object.entries(w.g.attributes)) light.setAttribute(name, some(a as BufferAttribute))
    for (const name of ['position', 'normal'] as const) if (w.g.morphAttributes[name]) light.morphAttributes[name] = w.g.morphAttributes[name]!.map((a) => some(a as BufferAttribute))
    if (cut.positions) light.setAttribute('position', new BufferAttribute(pick(cut.positions, 3, thin.from), 3))
    light.morphTargetsRelative = w.g.morphTargetsRelative
    light.setIndex(new BufferAttribute(thin.indices, 1))
    w.mesh.geometry = light
  })
}

/** The character with its bones, or null when there is no rig, the format can't hold one or it wasn't wanted. */
function skeletalRoot(scene: SceneLayer, spec: ExportSpec): { root: Group; clips: AnimationClip[]; info: SkeletonInfo; units: string; size: number } | null {
  if (spec.skeleton === false || !SKELETON_FORMATS.includes(spec.format)) return null
  const only = spec.objects?.length ? new Set(spec.objects) : undefined
  if (only) for (const id of only) if (!scene.hasNode(id)) throw new Error(`There is no object or group "${id}" on this 3D layer.`)
  if (!hasSkeleton(scene, only)) {
    if (spec.skeleton) throw new Error('There is no rigged character to export: bind objects to a rig with rig_3d first, or leave skeleton out.')
    return null
  }
  const px = new Box3()
  for (const p of scene.exportParts(only)) {
    if (!p.geometry.boundingBox) p.geometry.computeBoundingBox()
    px.union(p.geometry.boundingBox!.clone().applyMatrix4(p.world))
  }
  const s = px.getSize(new Vector3())
  const longest = Math.max(s.x, s.y, s.z) || 1
  const mm = spec.sizeMm && spec.sizeMm > 0 ? spec.sizeMm : 0
  const k = mm ? mm / longest : spec.unitsPerPixel && spec.unitsPerPixel > 0 ? spec.unitsPerPixel : 0.01
  // FBX is in centimetres, so the bones carry no scale of 100 into the engine.
  const file = spec.format === 'fbx' ? k * 100 : k
  const { root, clips, info } = skeletalGroup(scene, only, file, spec.skeleton === true || !spec.skeleton ? {} : spec.skeleton)
  return { root, clips, info, units: mm ? 'mm' : spec.unitsPerPixel ? 'units' : 'm', size: Math.round(longest * k * 100) / 100 }
}

async function viaBlender(glbBytes: Uint8Array, outputExt: string, params?: Record<string, unknown>): Promise<{ bytes: Uint8Array; via: string }> {
  const api = window.sxpaint
  const info = await api?.blenderInfo()
  if (!api || !info) throw new Error(`${outputExt === '.glb' ? 'Draco compression' : `${outputExt} files`} need Blender, which isn't installed. Install it from blender.org.`)
  const res = await api.blenderRun({ op: 'convert', inputData: glbBytes, inputExt: '.glb', outputExt, params })
  return { bytes: res.data!, via: `Blender ${info.version}` }
}

/** The format a file name asks for, or null. */
export function formatFromPath(path: string): ModelFormat | null {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase()
  if (ext === 'usd') return 'usdc'
  return (EXPORT_FORMATS as readonly string[]).includes(ext ?? '') ? (ext as ModelFormat) : null
}
