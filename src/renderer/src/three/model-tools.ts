// The AI bridge's model tools: import_3d, export_3d, save_asset, place_asset,
// list_assets, blender_render and blender_process. Each checks its input and
// throws a plain Error the bridge turns into an AI-facing message.

import { assetThumb, deleteAsset, listAssets, placeAsset, saveAsset, type PlaceAssetSpec } from './assets'
import { blenderProcess, blenderRender, type BlenderStep } from './blender'
import { exportModel, formatFromPath, SKELETON_FORMATS, type ModelFormat } from './export3d'
import { gameVersion } from './game-mesh'
import type { SkeletonSpec } from './skeleton-export'
import { importModel } from './import3d'
import type { SceneLayer } from './scene-layer'
import { activeScene, allScenes } from './state'
import type { Finish } from './types'

type Params = Record<string, unknown>

const str = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : String(v))
const numOr = (v: unknown, field: string): number | undefined => {
  if (v === undefined || v === null) return undefined
  const n = Number(v)
  if (!Number.isFinite(n)) throw new Error(`${field} must be a number.`)
  return n
}

export function sceneById(id: unknown, what = 'use'): SceneLayer {
  if (id !== undefined && id !== null && id !== '') {
    const s = allScenes().find((x) => x.layer.id === String(id))
    if (!s) throw new Error(`There is no 3D layer with id "${id}".`)
    return s
  }
  const s = activeScene() ?? allScenes()[0]
  if (!s) throw new Error(`There is no 3D layer to ${what}. Add a 3D object first.`)
  return s
}

export async function importTool(p: Params): Promise<unknown> {
  const path = str(p.path)
  if (!path) throw new Error('path is required: the model file.')
  return importModel({
    path,
    x: numOr(p.x, 'x'),
    y: numOr(p.y, 'y'),
    z: numOr(p.z, 'z'),
    size: numOr(p.size, 'size'),
    scale: numOr(p.scale, 'scale'),
    merge: typeof p.merge === 'boolean' ? p.merge : undefined,
    color: str(p.color),
    finish: str(p.finish) as Finish | undefined
  })
}

/** The skeleton settings of an export request. */
function skeletonSpec(v: unknown, format: ModelFormat): boolean | SkeletonSpec | undefined {
  if (v === undefined || v === null || typeof v === 'boolean') {
    if (v === true && !SKELETON_FORMATS.includes(format)) throw new Error(`.${format} files can't hold a skeleton; use .glb, .gltf, .fbx or .blend.`)
    return v ?? undefined
  }
  if (!SKELETON_FORMATS.includes(format)) throw new Error(`.${format} files can't hold a skeleton; use .glb, .gltf, .fbx or .blend.`)
  const s = v as Params
  const names = s.bone_names
  if (names !== undefined && names !== 'sxpaint' && names !== 'unreal') throw new Error('skeleton.bone_names is sxpaint or unreal.')
  if (s.origin !== undefined && s.origin !== 'ground' && s.origin !== 'canvas') throw new Error('skeleton.origin is ground or canvas.')
  return {
    animations: typeof s.animations === 'boolean' ? s.animations : Array.isArray(s.animations) ? s.animations.map(String) : undefined,
    fps: numOr(s.fps, 'skeleton.fps'),
    boneNames: names,
    rootBone: typeof s.root_bone === 'boolean' ? s.root_bone : undefined,
    origin: s.origin,
    combine: typeof s.combine === 'boolean' ? s.combine : undefined
  } as SkeletonSpec
}

/** Checks an export request; returns the job to run. */
export function planExport(p: Params): () => Promise<unknown> {
  const path = str(p.path)
  if (!path) throw new Error('path is required: where to write the model.')
  const format = (str(p.format) as ModelFormat | undefined) ?? formatFromPath(path)
  if (!format) throw new Error('Give format, or a path ending in .glb, .gltf, .stl, .obj, .ply, .3mf, .usdz, .fbx, .blend, .abc or .usdc.')
  const scene = sceneById(p.layer_id, 'export')
  const objects = Array.isArray(p.objects) ? (p.objects as unknown[]).map(String) : undefined
  const compress = str(p.compress) as 'none' | 'meshopt' | 'draco' | undefined
  if (compress && compress !== 'none' && format !== 'glb') throw new Error('compress is for .glb files.')
  if (compress === 'draco' && p.skeleton && typeof p.skeleton === 'object') throw new Error('Draco goes through Blender, which rebuilds the skeleton; use compress "meshopt" for characters.')
  const skeleton = skeletonSpec(p.skeleton, format)
  const lods = Array.isArray(p.lods) ? (p.lods as unknown[]).map(Number) : typeof p.lods === 'number' ? Array.from({ length: Math.round(p.lods) }, (_, i) => 0.5 ** (i + 1)) : []
  if (lods.length > 7 || lods.some((v) => !(v > 0 && v < 1))) throw new Error('lods is how many lighter files to write (1 to 7), or their shares of the triangles, each between 0 and 1, e.g. [0.5, 0.25, 0.1].')
  return async () => {
    const stem = path.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, '') || 'model'
    const full = /\.[a-z0-9]+$/i.test(path) ? path : `${path}.${format}`
    const out = await exportModel(scene, { format, objects, compress, copies: p.copies === 'meshes' ? 'meshes' : undefined, webp: p.webp === true, sizeMm: numOr(p.size_mm, 'size_mm'), unitsPerPixel: numOr(p.units_per_pixel, 'units_per_pixel'), skeleton }, stem)
    const api = window.sxpaint
    if (!api) throw new Error('Writing files needs the sxpaint desktop app.')
    await api.writeFile(full, out.bytes)
    const files = [full]
    for (const extra of out.extra ?? []) {
      const side = full.replace(/\.[^.]+$/, `.${extra.ext}`)
      await api.writeFile(side, extra.bytes)
      files.push(side)
    }
    // Levels of detail, a file each; the moves are in the first.
    const levels: { file: string; triangles: number }[] = []
    for (const [i, share] of lods.entries()) {
      const light = await exportModel(scene, { format, objects, compress, copies: p.copies === 'meshes' ? 'meshes' : undefined, webp: p.webp === true, sizeMm: numOr(p.size_mm, 'size_mm'), unitsPerPixel: numOr(p.units_per_pixel, 'units_per_pixel'), share, skeleton: skeleton === false ? false : SKELETON_FORMATS.includes(format) ? { ...(typeof skeleton === 'object' ? skeleton : {}), animations: false } : undefined }, stem)
      const file = full.replace(/(\.[^.]+)$/, `_LOD${i + 1}$1`)
      await api.writeFile(file, light.bytes)
      files.push(file)
      levels.push({ file, triangles: light.triangles })
    }
    return { files, format: out.format, objects: out.objects, triangles: out.triangles, ...(levels.length ? { lods: levels } : {}), bytes: out.bytes.length, longest_side: `${out.size} ${out.units}`, ...(out.skeleton ? { skeleton: { rigs: out.skeleton.rigs, animations: out.skeleton.clips }, ...(out.skeleton.notes.length ? { notes: out.skeleton.notes } : {}) } : {}), ...(out.via ? { via: out.via } : {}) }
  }
}

/** Checks a game-version request; returns the job to run. */
export function planGameVersion(p: Params): (job: { progress?: (share: number) => void }) => Promise<unknown> {
  const scene = sceneById(p.layer_id, 'lighten')
  const detail = p.detail && typeof p.detail === 'object' ? Object.fromEntries(Object.entries(p.detail as Params).map(([k, v]) => [k, Number(v)])) : undefined
  if (detail && Object.values(detail).some((v) => !(v > 0 && v <= 16))) throw new Error('detail holds a factor per object id, above 0 and up to 16.')
  const spec = {
    objects: Array.isArray(p.objects) ? (p.objects as unknown[]).map(String) : undefined,
    triangles: numOr(p.triangles, 'triangles'),
    texture: numOr(p.texture, 'texture'),
    bake: p.bake !== false,
    keep: p.keep_detailed !== false,
    detail
  }
  return (job) => gameVersion(scene, spec, job.progress)
}

export async function saveAssetTool(p: Params): Promise<unknown> {
  const scene = sceneById(p.layer_id, 'save from')
  const slots = p.slots && typeof p.slots === 'object' ? Object.fromEntries(Object.entries(p.slots as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined
  const saved = await saveAsset(scene, {
    name: String(p.name ?? ''),
    ids: Array.isArray(p.ids) ? (p.ids as unknown[]).map(String) : undefined,
    tags: Array.isArray(p.tags) ? (p.tags as unknown[]).map(String) : undefined,
    slots,
    kind: p.kind === 'lights' ? 'lights' : undefined
  })
  return { saved: { id: saved.id, name: saved.name, kind: saved.kind, tags: saved.tags, slots: saved.slots } }
}

export async function placeAssetTool(p: Params): Promise<unknown> {
  if (p.logo !== undefined && p.text !== undefined) throw new Error('Give logo or text, not both.')
  const rot = p.rotation as PlaceAssetSpec['rotation'] | undefined
  const target = activeScene()
  return placeAsset(
    {
      asset: String(p.asset ?? ''),
      x: numOr(p.x, 'x'),
      y: numOr(p.y, 'y'),
      z: numOr(p.z, 'z'),
      size: numOr(p.size, 'size'),
      rotation: rot,
      material: str(p.material),
      color: str(p.color),
      logo: str(p.logo),
      text: str(p.text),
      font: str(p.font),
      logo_color: str(p.logo_color),
      name: str(p.name)
    },
    target
  )
}

export async function listAssetsTool(p: Params): Promise<unknown> {
  if (p.delete !== undefined) return deleteAsset(String(p.delete))
  if (p.preview !== undefined) {
    const t = await assetThumb(String(p.preview))
    return { id: t.id, name: t.name, data: t.thumb.replace(/^data:image\/png;base64,/, ''), mimeType: 'image/png' }
  }
  const list = await listAssets(str(p.query), str(p.tag))
  return { assets: list.map((a) => ({ id: a.id, name: a.name, kind: a.kind, tags: a.tags, ...(a.slots.length ? { slots: a.slots } : {}), ...(a.builtin ? { built_in: true } : {}) })) }
}

export function planBlenderRender(p: Params): () => Promise<unknown> {
  const scene = sceneById(p.layer_id, 'render')
  if (!scene.objects.length) throw new Error('This 3D layer has no objects to render.')
  return async () =>
    blenderRender(scene, {
      engine: p.engine === 'eevee' ? 'eevee' : 'cycles',
      samples: numOr(p.samples, 'samples'),
      denoise: typeof p.denoise === 'boolean' ? p.denoise : undefined,
      transparent: typeof p.transparent === 'boolean' ? p.transparent : undefined,
      light_scale: numOr(p.light_scale, 'light_scale'),
      name: str(p.name)
    })
}

export function planBlenderProcess(p: Params): () => Promise<unknown> {
  const ids = Array.isArray(p.ids) ? (p.ids as unknown[]).map(String) : []
  if (!ids.length) throw new Error('ids must name the objects or groups to change.')
  const scene = allScenes().find((s) => s.hasNode(ids[0]))
  if (!scene) throw new Error(`There is no 3D object or group "${ids[0]}".`)
  const steps = (Array.isArray(p.steps) ? p.steps : []) as BlenderStep[]
  return async () => {
    const out = await blenderProcess(scene, ids, steps)
    return { id: out.id, kind: out.kind, parts: out.parts, triangles_before: out.before, triangles: out.triangles, ms: out.ms, blender: out.version, ...(out.warnings.length ? { warnings: out.warnings } : {}) }
  }
}
