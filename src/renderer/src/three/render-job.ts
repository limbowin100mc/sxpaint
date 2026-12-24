// render_3d: still renders of a 3D layer, its passes and its colour variants,
// each as a new 2D layer above it (and, if asked, a PNG in a folder).
//
// A render is a job: it runs on its own and reports progress, because a
// path-traced picture or a batch of variants can take longer than one request.

import { editor } from '../engine/editor'
import { yieldNow } from '../motion/export'
import { Layer } from '../engine/layer'
import { type LookSpec, lookPatch } from './api'
import type { AuxPass, SceneLayer } from './scene-layer'
import { activeScene, allScenes } from './state'
import { lastDenoise, lastTracer } from './pathtrace'
import { nativeOptions } from '../engine/native'
import type { GroupData, ObjectData, RenderQuality, RenderSettings } from './types'
import * as M from '../motion/motion'
import { objKey, type ObjProp } from '../motion/model'

/** The passes render_3d makes. `mask:<id>` is also accepted, for one object or group. */
export const RENDER_PASSES = ['beauty', 'alpha', 'depth', 'normal', 'id', 'material', 'shadow', 'ao'] as const
export type RenderPassName = (typeof RENDER_PASSES)[number]

export interface Render3dSpec {
  /** The 3D layer to render. Default: the active one, or the first. */
  layer?: string
  engine?: RenderQuality
  samples?: number
  bounces?: number
  denoise?: boolean
  /** Which native denoiser: auto (Open Image Denoise when installed), oidn (the same), or built-in (often better on glass). */
  denoiser?: 'auto' | 'oidn' | 'built-in'
  passes?: string[]
  /** Only this part of the canvas, in canvas pixels. */
  region?: { x: number; y: number; w: number; h: number }
  /** Each is rendered with these looks on the named objects ('*' for all). */
  variants?: { name: string; set: Record<string, LookSpec> }[]
  /** Also save each picture as a PNG in this folder. */
  folder?: string
  /** Put each picture on a new layer. Default true. */
  layers?: boolean
  /** Render the scene as it is at this time on the timeline (its keyframes: a baked simulation, say). */
  time?: number
}

const DEG = Math.PI / 180

/**
 * Puts the keyed values of objects and groups at time `t` into the scene's
 * own data, for renders that read the data (the path tracer). Returns what
 * puts it back.
 */
export function poseSceneAt(scene: SceneLayer, t: number): () => void {
  const before = scene.snapshot()
  const data = JSON.parse(before) as { objects: ObjectData[]; groups?: GroupData[] }
  const layer = scene.layer
  let changed = false
  const value = (id: string, p: ObjProp): number | null => (M.isAnimated(layer, objKey(id, p)) ? M.valueAt(layer, objKey(id, p), t) : null)
  const move = (n: { id: string; position: ObjectData['position']; rotation: ObjectData['rotation'] }): void => {
    const v = (p: ObjProp): number | null => value(n.id, p)
    const x = v('x'), y = v('y'), z = v('z'), rx = v('rotation_x'), ry = v('rotation_y'), rz = v('rotation_z')
    if (x !== null) n.position.x = x
    if (y !== null) n.position.y = y
    if (z !== null) n.position.z = z
    if (rx !== null) n.rotation.x = rx * DEG
    if (ry !== null) n.rotation.y = ry * DEG
    if (rz !== null) n.rotation.z = -rz * DEG
    if ([x, y, z, rx, ry, rz].some((a) => a !== null)) changed = true
  }
  for (const o of data.objects) {
    move(o)
    const k = value(o.id, 'scale'), a = value(o.id, 'opacity')
    if (k !== null) {
      changed = true
      if (k <= 1e-3) o.visible = false
      else o.size = { w: o.size.w * k, h: o.size.h * k, d: o.size.d * k }
    }
    if (a !== null) {
      changed = true
      if (a <= 1e-3) o.visible = false
      else o.opacity = Math.min(1, (o.opacity ?? 1) * a)
    }
  }
  for (const g of data.groups ?? []) {
    move(g)
    const k = value(g.id, 'scale')
    if (k !== null) {
      changed = true
      if (k <= 1e-3) g.visible = false
      else g.scale *= k
    }
  }
  if (!changed) return () => undefined
  scene.load(JSON.stringify(data))
  return () => scene.load(before)
}

export interface RenderOutput {
  layer_id?: string
  name: string
  pass: string
  variant?: string
  file?: string
  /** For id and material passes: each object's colour. */
  legend?: Record<string, string>
}

export interface Progress {
  signal: AbortSignal
  progress(done: number, note?: string): void
}

export class RenderInputError extends Error {}

const bad = (msg: string): never => {
  throw new RenderInputError(msg)
}

function sceneFor(id?: string): SceneLayer {
  if (id !== undefined) {
    const s = allScenes().find((x) => x.layer.id === id)
    if (!s) bad(`There is no 3D layer with id "${id}".`)
    return s!
  }
  const s = activeScene() ?? allScenes()[0]
  if (!s) bad('There is no 3D layer to render. Add a 3D object first.')
  return s!
}

/** Checks the request; returns what to render, so input errors come back before the job starts. */
export async function planRender(spec: Render3dSpec): Promise<{
  scene: SceneLayer
  settings: Partial<RenderSettings>
  passes: string[]
  variants: { name: string; changes: Map<string, Partial<ObjectData>> | null }[]
  region?: { x: number; y: number; w: number; h: number }
}> {
  const scene = sceneFor(spec.layer)
  if (!scene.objects.length) bad('This 3D layer has no objects to render.')
  const engine = spec.engine ?? scene.renderSettings.quality
  if (!['standard', 'high', 'path'].includes(engine)) bad('engine must be "standard", "high" or "path".')
  const settings: Partial<RenderSettings> = { quality: engine }
  if (spec.samples !== undefined) settings.samples = spec.samples
  else if (engine === 'path' && scene.renderSettings.quality !== 'path') settings.samples = 256
  if (spec.bounces !== undefined) settings.bounces = spec.bounces
  if (spec.denoise !== undefined) settings.denoise = spec.denoise

  const passes = [...new Set((spec.passes?.length ? spec.passes : ['beauty']).map((p) => String(p).trim()))]
  for (const p of passes) {
    if (p.startsWith('mask:')) {
      const id = p.slice(5)
      const kind = scene.nodeKind(id)
      if (kind !== 'object' && kind !== 'group') bad(`${p}: there is no object or group "${id}" on this layer.`)
    } else if (!(RENDER_PASSES as readonly string[]).includes(p)) {
      bad(`Unknown pass "${p}". Passes: ${RENDER_PASSES.join(', ')}, mask:<object or group id>.`)
    }
  }
  if (passes.length > 12) bad('At most 12 passes in one render.')

  const variants: { name: string; changes: Map<string, Partial<ObjectData>> | null }[] = []
  if (spec.variants?.length) {
    if (spec.variants.length > 24) bad('At most 24 variants in one render.')
    const names = new Set<string>()
    for (const [i, v] of spec.variants.entries()) {
      const name = String(v?.name ?? '').trim().slice(0, 60)
      if (!name) bad(`variants[${i}] needs a name.`)
      if (names.has(name.toLowerCase())) bad(`Two variants are called "${name}".`)
      names.add(name.toLowerCase())
      if (!v.set || typeof v.set !== 'object') bad(`variants[${i}].set must map object or group ids ('*' for all) to looks.`)
      const changes = new Map<string, Partial<ObjectData>>()
      for (const [id, look] of Object.entries(v.set)) {
        const targets = id === '*' ? scene.objects.map((o) => o.id) : scene.nodeKind(id) === 'object' ? [id] : scene.nodeKind(id) === 'group' ? scene.descendants(id).filter((d) => scene.nodeKind(d) === 'object') : bad(`variants[${i}].set: there is no object or group "${id}" on this layer.`)
        for (const t of targets) {
          const obj = scene.getObject(t)!
          try {
            // Later entries win, so '*' first and then single objects reads naturally.
            changes.set(t, { ...(changes.get(t) ?? {}), ...(await lookPatch({ ...obj, ...(changes.get(t) ?? {}) } as ObjectData, look)) })
          } catch (err) {
            bad(`variants[${i}] (${name}): ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      }
      variants.push({ name, changes })
    }
  } else {
    variants.push({ name: '', changes: null })
  }

  let region: { x: number; y: number; w: number; h: number } | undefined
  if (spec.region) {
    const { x, y, w, h } = spec.region
    if (![x, y, w, h].every((n) => typeof n === 'number' && Number.isFinite(n))) bad('region needs x, y, w and h in canvas pixels.')
    const x0 = Math.max(0, x), y0 = Math.max(0, y)
    const x1 = Math.min(scene.layer.width, x + w), y1 = Math.min(scene.layer.height, y + h)
    if (x1 - x0 < 1 || y1 - y0 < 1) bad('region is outside the canvas.')
    region = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
  }
  return { scene, settings, passes, variants, region }
}

async function pngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'))
  if (!blob) throw new Error('Could not encode the render as PNG.')
  return new Uint8Array(await blob.arrayBuffer())
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'render'

/** Renders what planRender checked. Pictures land as layers above the 3D layer in one undo step. */
export async function runRender(
  spec: Render3dSpec, plan: Awaited<ReturnType<typeof planRender>>, job: Progress
): Promise<{ outputs: RenderOutput[]; seconds: number; denoise?: { engine: string; ms: number }; tracer?: string }> {
  const denoiseBefore = lastDenoise
  const engineBefore = nativeOptions.engine
  if (spec.denoiser) nativeOptions.engine = spec.denoiser === 'built-in' ? 'built-in' : 'auto'
  try {
    return await renderAll(spec, plan, job, denoiseBefore)
  } finally {
    nativeOptions.engine = engineBefore
  }
}

async function renderAll(
  spec: Render3dSpec, plan: Awaited<ReturnType<typeof planRender>>, job: Progress, denoiseBefore: typeof lastDenoise
): Promise<{ outputs: RenderOutput[]; seconds: number; denoise?: { engine: string; ms: number }; tracer?: string }> {
  const t0 = performance.now()
  const { scene, settings, passes, variants, region } = plan
  const total = variants.length * passes.length
  let done = 0
  const pictures: { canvas: HTMLCanvasElement; out: RenderOutput }[] = []
  const tell = (part: number, what: string): void => job.progress((done + part) / total, what)

  const unpose = spec.time !== undefined ? poseSceneAt(scene, spec.time) : null
  try {
  for (const v of variants) {
    const run = async (): Promise<void> => {
      for (const pass of passes) {
        if (job.signal.aborted) throw new DOMException('Cancelled', 'AbortError')
        const what = `${v.name ? v.name + ' · ' : ''}${pass}`
        tell(0, what)
        let canvas: HTMLCanvasElement
        let legend: Record<string, string> | undefined
        if (pass === 'beauty') {
          canvas = await scene.renderStill(settings, { region, signal: job.signal, progress: (f) => tell(f, what) })
        } else if (pass === 'shadow' && scene.canTrace()) {
          // Traced, so it is the same soft shadow the path-traced picture has.
          const n = Math.max(64, settings.quality === 'path' ? (settings.samples ?? scene.renderSettings.samples) : 128)
          canvas = await scene.renderStill({ ...settings, quality: 'path', samples: Math.min(n, 512) }, { region, signal: job.signal, progress: (f) => tell(f, what), shadowOnly: true })
        } else if (pass === 'ao') {
          canvas = await scene.renderAo(Math.min(settings.samples ?? 128, 256), { region, signal: job.signal, progress: (f) => tell(f, what) })
        } else {
          const kind: AuxPass = pass.startsWith('mask:') ? 'mask' : (pass as AuxPass)
          const r = scene.renderAux(kind, { ids: pass.startsWith('mask:') ? [pass.slice(5)] : undefined, region })
          canvas = r.canvas
          legend = r.legend
        }
        const name = `${v.name || scene.layer.name} · ${pass}`
        pictures.push({ canvas, out: { name, pass, ...(v.name ? { variant: v.name } : {}), ...(legend ? { legend } : {}) } })
        done++
        // Let the app draw between pictures.
        await yieldNow()
      }
    }
    if (v.changes) await scene.withLooks(v.changes, run)
    else await run()
  }
  } finally {
    unpose?.()
  }

  if (spec.folder) {
    const api = window.sxpaint
    if (!api) bad('Saving renders needs the sxpaint desktop app.')
    const folder = spec.folder.replace(/[\\/]+$/, '')
    const sep = folder.includes('\\') ? '\\' : '/'
    for (const p of pictures) {
      const file = `${folder}${sep}${slug(p.out.variant ?? 'render')}-${slug(p.out.pass)}.png`
      await api!.writeFile(file, await pngBytes(p.canvas))
      p.out.file = file
    }
  }

  if (spec.layers !== false && pictures.length) {
    editor.structural(pictures.length === 1 ? 'Render 3D' : `Render 3D (${pictures.length} pictures)`, () => {
      let at = editor.layers.indexOf(scene.layer)
      for (const p of pictures) {
        const layer = new Layer(editor.width, editor.height, p.out.name)
        layer.ctx.drawImage(p.canvas, 0, 0)
        editor.layers.splice(++at, 0, layer)
        p.out.layer_id = layer.id
      }
      // Variants beyond the first start hidden, so the stack shows one picture at a time.
      if (variants.length > 1) {
        for (const p of pictures) {
          const first = variants[0].name
          if (p.out.variant !== first) editor.layerById(p.out.layer_id!)!.visible = false
        }
      }
    })
  }
  const traced = pictures.some((p) => (p.out.pass === 'beauty' && settings.quality === 'path') || p.out.pass === 'ao' || (p.out.pass === 'shadow' && scene.canTrace()))
  const denoise = lastDenoise !== denoiseBefore && lastDenoise ? { engine: lastDenoise.engine, ms: Math.round(lastDenoise.ms) } : undefined
  return { outputs: pictures.map((p) => p.out), seconds: Math.round((performance.now() - t0) / 100) / 10, ...(denoise ? { denoise } : {}), ...(traced ? { tracer: lastTracer ? `sxpaint's own engine on ${lastTracer}` : 'WebGL' } : {}) }
}
