// The Blender bridge: when Blender is installed, sxpaint hands it the scene as
// GLB and gets back a Cycles render of the same view (camera, lights and the
// canvas shadow matched), or the same objects changed by Blender's own tools
// (decimate, remesh, subdivide, smooth...).

import { DataUtils, Euler, HalfFloatType, Matrix4, type Texture } from 'three'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import { editor } from '../engine/editor'
import { decodeImage } from '../engine/io'
import { importModel, type ImportResult } from './import3d'
import type { SceneLayer } from './scene-layer'

export interface BlenderStatus {
  installed: boolean
  version?: string
  path?: string
}

export async function blenderStatus(): Promise<BlenderStatus> {
  const info = await window.sxpaint?.blenderInfo()
  return info ? { installed: true, version: info.version, path: info.path } : { installed: false }
}

async function needBlender(): Promise<NonNullable<Awaited<ReturnType<NonNullable<typeof window.sxpaint>['blenderInfo']>>>> {
  const info = await window.sxpaint?.blenderInfo()
  if (!info) throw new Error('Blender is not installed (or not where sxpaint looks). Install it from blender.org, or set SXPAINT_BLENDER to blender.exe and restart sxpaint.')
  return info
}

async function sceneGlb(scene: SceneLayer, only?: Set<string>): Promise<Uint8Array> {
  await scene.shapesReady()
  const root = scene.exportGroup(only)
  try {
    const out = await new GLTFExporter().parseAsync(root, { binary: true, onlyVisible: true })
    return new Uint8Array(out as ArrayBuffer)
  } finally {
    root.traverse((c) => (c as { material?: { dispose(): void } }).material?.dispose())
  }
}

export interface BlenderRenderSpec {
  /** Rays per pixel. Default 128. */
  samples?: number
  engine?: 'cycles' | 'eevee'
  denoise?: boolean
  /** Keep the background see-through (default), with the drop shadow on the canvas. */
  transparent?: boolean
  /** Brighten or dim every light. Default 1. */
  light_scale?: number
  /** Name of the layer the render goes on. */
  name?: string
}

export interface BlenderRenderResult {
  layerId: string
  width: number
  height: number
  ms: number
  version: string
}

/** Renders a 3D layer in Blender and puts the picture on a new layer above it. */
export async function blenderRender(scene: SceneLayer, spec: BlenderRenderSpec = {}): Promise<BlenderRenderResult> {
  const info = await needBlender()
  if (!scene.objects.length) throw new Error('This 3D layer has no objects to render.')
  const glb = await sceneGlb(scene)
  const { environment, ...rig } = await scene.renderRigReady()
  // The surroundings go along as a Radiance picture (or the HDRI file itself), turned to match.
  const pano = rig.world.hdri ? null : panoramaHdr(environment)
  const world = { ...rig.world, mapping: blenderMapping(rig.world.rotation), ...(pano ? { env: 'world.hdr' } : rig.world.hdri ? { env_path: rig.world.hdri } : {}) }
  const res = await window.sxpaint!.blenderRun({
    op: 'render',
    inputData: glb,
    inputExt: '.glb',
    outputExt: '.png',
    ...(pano ? { extraFiles: [{ name: 'world.hdr', data: pano }] } : {}),
    params: {
      rig: { ...rig, world },
      width: rig.width,
      height: rig.height,
      samples: Math.max(1, Math.min(4096, Math.round(spec.samples ?? 128))),
      engine: spec.engine === 'eevee' ? 'eevee' : 'cycles',
      denoise: spec.denoise !== false,
      transparent: spec.transparent !== false,
      light_scale: typeof spec.light_scale === 'number' && spec.light_scale > 0 ? spec.light_scale : 1
    }
  })
  const img = await decodeImage(res.data!, 'image/png')
  // One undo step: the new layer, with the picture on it, above the active layer.
  const layer = editor.addLayer({
    name: (spec.name?.trim() || `Blender render (${spec.engine === 'eevee' ? 'EEVEE' : 'Cycles'})`).slice(0, 80),
    init: (l) => l.ctx.drawImage(img, 0, 0, editor.width, editor.height)
  })
  return { layerId: layer.id, width: img.width, height: img.height, ms: res.ms, version: info.version }
}

/**
 * The Mapping node rotation (Blender's XYZ Euler) that makes Blender read a
 * panorama the way sxpaint does: three.js and Blender start equirectangular
 * pictures half a turn apart, and their axes differ (y up against z up).
 */
function blenderMapping(rotation: number[]): number[] {
  const toB = new Matrix4().set(1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1)
  const half = new Matrix4().makeRotationY(Math.PI)
  const r = new Matrix4().makeRotationFromEuler(new Euler(rotation[0] ?? 0, rotation[1] ?? 0, rotation[2] ?? 0))
  const m = toB.clone().multiply(half).multiply(r).multiply(toB.clone().invert())
  // Blender's XYZ order turns about x first: three.js calls that order ZYX.
  const e = new Euler().setFromRotationMatrix(m, 'ZYX')
  return [e.x, e.y, e.z]
}

/** A float panorama (rows from the bottom) as a Radiance .hdr file, top row first. */
function panoramaHdr(t: Texture | null): Uint8Array | null {
  const img = t?.image as { data?: ArrayLike<number>; width?: number; height?: number } | undefined
  if (!img?.data || !img.width || !img.height) return null
  const { width: w, height: h } = img as { width: number; height: number }
  const src = img.data
  const half = (t as Texture).type === HalfFloatType
  const channels = src.length / (w * h)
  const head = new TextEncoder().encode(`#?RADIANCE
FORMAT=32-bit_rle_rgbe

-Y ${h} +X ${w}
`)
  const out = new Uint8Array(head.length + w * h * 4)
  out.set(head)
  let o = head.length
  const f = (v: number): number => (half ? DataUtils.fromHalfFloat(v) : v)
  for (let y = h - 1; y >= 0; y--) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * channels
      const r = Math.max(0, f(src[i])), g = Math.max(0, f(src[i + 1])), b = Math.max(0, f(src[i + 2]))
      const v = Math.max(r, g, b)
      if (v < 1e-32) {
        o += 4
        continue
      }
      const e = Math.ceil(Math.log2(v))
      const scale = 256 / 2 ** e
      out[o++] = Math.min(255, Math.floor(r * scale))
      out[o++] = Math.min(255, Math.floor(g * scale))
      out[o++] = Math.min(255, Math.floor(b * scale))
      out[o++] = e + 128
    }
  }
  return out
}

export type BlenderStep =
  | { op: 'decimate'; ratio?: number }
  | { op: 'remesh'; detail?: number }
  | { op: 'subdivide'; levels?: number }
  | { op: 'smooth'; iterations?: number }
  | { op: 'triangulate' }
  | { op: 'weld'; distance?: number }
  | { op: 'shade_smooth' }
  | { op: 'shade_flat' }

const STEP_OPS = ['decimate', 'remesh', 'subdivide', 'smooth', 'triangulate', 'weld', 'shade_smooth', 'shade_flat']

/**
 * Sends objects to Blender, runs its tools on them in order, and brings the
 * result back in their place (one undo step). They come back as imported
 * models (shape 'mesh') with their materials.
 */
export async function blenderProcess(scene: SceneLayer, ids: string[], steps: BlenderStep[]): Promise<ImportResult & { ms: number; version: string; before: number }> {
  const info = await needBlender()
  if (!Array.isArray(steps) || !steps.length) throw new Error('steps must list at least one change, e.g. [{ "op": "decimate", "ratio": 0.3 }].')
  for (const s of steps) if (!STEP_OPS.includes(s?.op)) throw new Error(`Each step's op must be one of ${STEP_OPS.join(', ')}.`)
  if (!ids.length) throw new Error('ids must name the objects or groups to change.')
  for (const id of ids) if (!scene.hasNode(id) || scene.nodeKind(id) === 'light') throw new Error(`There is no object or group "${id}" on this 3D layer.`)
  const only = new Set(ids)
  const { center } = scene.nodesBox(ids)
  const glb = await sceneGlb(scene, only)
  const before = countTriangles(scene, only)
  const res = await window.sxpaint!.blenderRun({ op: 'modify', inputData: glb, inputExt: '.glb', outputExt: '.glb', steps: steps as unknown as Record<string, unknown>[] })
  const name = ids.length === 1 ? (scene.getObject(ids[0])?.name ?? scene.getGroup(ids[0])?.name ?? 'Model') : 'Model'
  // The GLB is written at 1 cm to the pixel: 100 pixels to the metre brings it back at its size.
  const out = await importModel({ bytes: res.data, name: `${name}.glb`, x: center.x, y: center.y, z: center.z, scale: 100, merge: false, replace: ids }, scene)
  return { ...out, ms: res.ms, version: info.version, before }
}

function countTriangles(scene: SceneLayer, only: Set<string>): number {
  const root = scene.exportGroup(only)
  let n = 0
  root.traverse((c) => {
    const g = (c as { geometry?: { index: { count: number } | null; getAttribute(n: string): { count: number } } }).geometry
    if (g) n += (g.index ? g.index.count : g.getAttribute('position').count) / 3
    ;(c as { material?: { dispose(): void } }).material?.dispose()
  })
  return Math.round(n)
}
