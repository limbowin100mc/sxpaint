// The workshop: an object built by a script (build_3d). The script runs in a
// worker with the parts kit (kit.ts); what it adds becomes ordinary objects in
// one group. The group keeps the script, its sizes and its seed, so it can be
// built again with other sizes, or shuffled, from the panel or by a tool.

import wasmUrl from 'manifold-3d/manifold.wasm?url'
import workerUrl from './kit-worker.ts?worker&url'
import { editor } from '../../engine/editor'
import { newId } from '../../engine/geom'
import { lookPatch, materialLibrary, type LookSpec } from '../api'
import { describeMaterial } from '../describe'
import { isWeave } from '../craft'
import { glassSize } from '../materials'
import { addMesh } from '../mesh-store'
import { ensureScene } from '../objects'
import { outlineFont } from '../outlines'
import type { SceneLayer } from '../scene-layer'
import { allScenes, sceneEdit, selectNode } from '../state'
import type { BuildData, GroupData, ObjectData, Vec3 } from '../types'
import { KIT_NAMES, type Built, type KitFont, type P3 } from './kit'
import type { WorkerJob } from './kit-worker'

/** A script that runs longer than this is stopped. */
const TIME_LIMIT = 60_000

export interface BuildSpec {
  /** A group this tool made: build it again. */
  id?: string
  code?: string
  sizes?: Record<string, number>
  seed?: number
  /** Names the script uses for fonts, each "Family", "Family 600", "Family 600 italic" or a font file. */
  fonts?: Record<string, string>
  name?: string
  x?: number
  y?: number
  z?: number
  /** Pixels the longest side takes on the canvas. */
  size?: number
  /** Script units; 0 for none. */
  soft_edges?: number
}

// ── Running the script ─────────────────────────────────────────────────────

let kitCode: Promise<string> | null = null
let wasm: Promise<ArrayBuffer> | null = null

const got = async (url: string): Promise<Response> => {
  const r = await fetch(url)
  if (!r.ok && r.status !== 0) throw new Error(`The workshop's own files couldn't be read (${r.status}).`)
  return r
}

async function runScript(code: string, job: WorkerJob): Promise<Built> {
  if (code.length > 200_000) throw new Error('The script is too long: at most 200,000 characters.')
  // While developing, the worker is served as modules; built, it is one file.
  kitCode ??= import.meta.env.DEV ? Promise.resolve(`import ${JSON.stringify(new URL(workerUrl, location.href).href)};`) : got(workerUrl).then((r) => r.text())
  const kit = await kitCode
  if (/\b(cut|join|common)\s*\(/.test(code)) {
    wasm ??= got(wasmUrl).then((r) => r.arrayBuffer())
    job.wasm = await wasm
  }
  job.forms = /\bform\s*\(/.test(code)
  const head = `${kit}\n;self.__build = (kit) => { "use strict"; const { ${KIT_NAMES.join(', ')} } = kit; {\n`
  const first = head.split('\n').length
  const url = URL.createObjectURL(new Blob([head, code, '\n} }'], { type: 'text/javascript' }))
  const worker = new Worker(url, import.meta.env.DEV ? { type: 'module' } : undefined)
  const lines = code.split('\n')
  const where = (line: number): string => (line >= 1 && line <= lines.length ? ` (line ${line}: ${lines[line - 1].trim().slice(0, 100)})` : '')
  try {
    return await new Promise<Built>((resolve, reject) => {
      const late = setTimeout(() => reject(new Error(`The script ran for over ${TIME_LIMIT / 1000} seconds and was stopped. Look for a loop that never ends, or use fewer segments.`)), TIME_LIMIT)
      const done = (fn: () => void): void => { clearTimeout(late); fn() }
      worker.onmessage = (e: MessageEvent<{ built?: Built; error?: string; stack?: string }>) => done(() => {
        if (e.data.built) return resolve(e.data.built)
        const at = [...(e.data.stack ?? '').matchAll(/:(\d+):\d+/g)].map((m) => Number(m[1]) - first + 1).find((n) => n >= 1 && n <= lines.length)
        reject(new Error(`${e.data.error ?? 'The script failed.'}${at ? where(at) : ''}`))
      })
      worker.onerror = (e) => done(() => (e.preventDefault(), reject(new Error(`${(e.message || 'The script couldn\'t be read.').replace(/^Uncaught /, '')}${where(e.lineno - first + 1)}`))))
      worker.postMessage(job)
    })
  } finally {
    worker.terminate()
    URL.revokeObjectURL(url)
  }
}

const kitFonts = new Map<string, KitFont>()

async function kitFont(asked: string, code: string): Promise<KitFont> {
  const extra = [...new Set(code)].filter((c) => c > '~').join('')
  const key = `${asked}|${extra}`
  const hit = kitFonts.get(key)
  if (hit) return hit
  const file = /[\\/]|\.(ttf|otf|woff)$/i.test(asked)
  const m = file ? null : /^(.*?)(?:\s+([1-9]00))?(\s+italic)?$/i.exec(asked.trim())
  const { font } = await outlineFont((m ? m[1] : asked) || undefined, m?.[2] ? Number(m[2]) : 700, !!m?.[3])
  const chars = [...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), ...extra]
  const out: KitFont = { glyphs: {}, kern: {}, cap: 70 }
  const glyphs = chars.map((c) => ({ c, g: font.charToGlyph(c) })).filter(({ c, g }) => g.index !== 0 || c === ' ')
  for (const { c, g } of glyphs) {
    out.glyphs[c] = {
      advance: ((g.advanceWidth ?? 0) * 100) / font.unitsPerEm,
      path: g.getPath(0, 0, 100).commands.map((k) => (k.type === 'Z' ? ['Z'] : k.type === 'C' ? ['C', k.x1, k.y1, k.x2, k.y2, k.x, k.y] : k.type === 'Q' ? ['Q', k.x1, k.y1, k.x, k.y] : [k.type, k.x, k.y]))
    }
  }
  for (const a of glyphs) for (const b of glyphs) {
    const k = font.getKerningValue(a.g, b.g)
    if (k) out.kern[a.c + b.c] = (k * 100) / font.unitsPerEm
  }
  const cap = font.charToGlyph('H').getBoundingBox()
  if (cap.y2 > cap.y1) out.cap = ((cap.y2 - cap.y1) * 100) / font.unitsPerEm
  kitFonts.set(key, out)
  return out
}

// ── From parts to objects ──────────────────────────────────────────────────

/** What a part looks like as made, to tell whether the user changed it since. */
const print = (o: Pick<ObjectData, 'color' | 'finish' | 'material'>): string => {
  const s = JSON.stringify([o.color, o.finish, o.material ?? null])
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return (h >>> 0).toString(36)
}

/** Lengths in a script's material are in script units, like everything else in it. */
function scaled(look: LookSpec, k: number): LookSpec {
  const m = look.material as Record<string, unknown> | null | undefined
  if (!m || typeof m !== 'object') return look
  const out: Record<string, unknown> = { ...m }
  for (const f of ['edge', 'thickness', 'attenuationDistance', 'subsurfaceRadius']) if (typeof out[f] === 'number') out[f] = (out[f] as number) * k
  if (out.craft && typeof out.craft === 'object' && typeof (out.craft as { size?: unknown }).size === 'number') out.craft = { ...out.craft, size: (out.craft as { size: number }).size * k }
  if (out.displacement && typeof out.displacement === 'object' && typeof (out.displacement as { amount?: unknown }).amount === 'number') out.displacement = { ...out.displacement, amount: (out.displacement as { amount: number }).amount * k }
  return { ...look, material: out }
}

async function dress(o: ObjectData, look: unknown, k: number, whole: number, cloth: number, soft: number | undefined, warn: (s: string) => void): Promise<void> {
  const size = glassSize(o.size)
  if (look !== undefined && look !== null) {
    let patch: Partial<ObjectData>
    if (typeof look === 'string') {
      if (/^#[0-9a-f]{3,8}$/i.test(look.trim())) patch = await lookPatch(o, { color: look.trim() }, size)
      else patch = await lookPatch(o, { preset: look }, size).catch(async () => {
        const { ignored } = describeMaterial(look, await materialLibrary())
        if (ignored.length) warn(`"${look}": didn't know ${ignored.map((w) => `"${w}"`).join(', ')}.`)
        return lookPatch(o, { describe: look }, size)
      })
    } else if (typeof look === 'object') patch = await lookPatch(o, scaled(look as LookSpec, k), size)
    else throw new Error(`${o.name}: a material is a name ("brushed titanium") or an object like { preset, color, material }.`)
    Object.assign(o, patch)
  }
  const m = { ...o.material }
  // Marks are sized by the whole thing, not by each part, so the same cloth runs over all of it.
  if (m.craft && isWeave(m.craft.kind)) {
    m.craft = { ...m.craft }
    if (m.craft.uv === undefined) m.craft.uv = cloth * k
    m.craft.size ??= whole * 0.0075
  }
  if (m.edge === undefined && soft !== 0) {
    const edge = Math.min(soft ? soft * k : whole * 0.002, Math.min(o.size.w, o.size.h, o.size.d) * 0.2)
    if (edge > whole * 0.0004) m.edge = Math.round(edge * 1000) / 1000
  }
  m.sizeRef = Math.round(size * 1000) / 1000
  o.material = m
}

const find = (id: string): { scene: SceneLayer; group: GroupData } | null => {
  for (const scene of allScenes()) {
    const group = scene.getGroup(id)
    if (group) return { scene, group }
  }
  return null
}

export interface BuildResult {
  id: string
  name: string
  seed: number
  sizes: Built['sizes']
  triangles: number
  width: number
  height: number
  depth: number
  scale: number
  parts: { name: string; count?: number; id?: string; w: number; h: number; d: number }[]
  notes: string[]
  warnings: string[]
}

export async function buildObject(spec: BuildSpec): Promise<BuildResult> {
  const old = spec.id ? find(spec.id) : null
  if (spec.id && !old) throw new Error(`There is no group "${spec.id}".`)
  const was = old?.group.build
  if (old && !was) throw new Error(`"${old.group.name}" wasn't made by a build script.`)
  const code = spec.code ?? was?.code
  if (!code?.trim()) throw new Error('code is required: a script that makes parts and adds them.')
  const seed = Math.max(0, Math.min(1e6, Math.round(spec.seed ?? was?.seed ?? 1)))
  const sizes = { ...Object.fromEntries((was?.sizes ?? []).map((s) => [s.name, s.value])), ...(spec.sizes ?? {}) }
  const fonts = { ...was?.fonts, ...spec.fonts }
  const job: WorkerJob = { seed, sizes, fonts: {} }
  if (/\btext\s*\(/.test(code)) {
    job.fonts!.default = await kitFont(fonts.default ?? '', code)
    for (const [name, asked] of Object.entries(fonts)) job.fonts![name] = await kitFont(asked, code)
  }
  const built = await runScript(code, job)
  const unknown = Object.keys(spec.sizes ?? {}).filter((n) => !built.sizes.some((s) => s.name === n))
  if (unknown.length) throw new Error(`The script has no size called ${unknown.map((n) => `"${n}"`).join(', ')}. It has: ${built.sizes.map((s) => s.name).join(', ') || 'none'}.`)

  const extent = built.max.map((v, i) => v - built.min[i]) as P3
  // A new build is fitted to the canvas; building again keeps its scale and origin.
  const k = was && !spec.size ? was.scale : (spec.size ?? Math.min(editor.width, editor.height) * 0.72) / Math.max(extent[0], extent[1], 1e-6)
  const origin: P3 = was?.origin ?? (built.min.map((v, i) => (v + built.max[i]) / 2) as P3)
  const base: Vec3 = old ? old.group.pivot : { x: spec.x ?? editor.width / 2, y: spec.y ?? editor.height / 2, z: spec.z ?? 0 }
  const whole = Math.max(...extent) * k
  const soft = spec.soft_edges ?? was?.edge

  // Parts the user recoloured keep what they were given while only sizes change.
  const kept = new Map<string, Pick<ObjectData, 'color' | 'finish' | 'material'>>()
  if (old && was && spec.code === undefined) for (const [id, mark] of was.made) {
    const o = old.scene.getObject(id)
    if (o && mark && print(o) !== mark) kept.set(o.name, { color: o.color, finish: o.finish, material: o.material })
  }

  const meshes = built.meshes.map((m) => addMesh({ positions: m.positions, normals: m.normals, uvs: m.uvs, indices: m.indices, ...(m.colors ? { colors: m.colors } : {}) }))
  const id = old?.group.id ?? newId('grp')
  const groups: GroupData[] = [], objects: ObjectData[] = [], made: [string, string][] = []
  const sub = new Map<string, string>(), warnings = new Set<string>()
  for (const b of built.objects) {
    if (b.group && !sub.has(b.group)) {
      const g: GroupData = { id: newId('grp'), name: b.group, parent: id, position: { ...base }, pivot: { ...base }, rotation: { x: 0, y: 0, z: 0 }, scale: 1, collapsed: true }
      sub.set(b.group, g.id)
      groups.push(g)
      made.push([g.id, ''])
    }
    const o: ObjectData = {
      id: newId('obj'), name: b.name, shape: 'mesh', mesh: meshes[b.mesh], parent: b.group ? sub.get(b.group)! : id,
      position: { x: base.x + (b.position[0] - origin[0]) * k, y: base.y - (b.position[1] - origin[1]) * k, z: base.z + (b.position[2] - origin[2]) * k },
      rotation: { x: b.rotation[0], y: b.rotation[1], z: b.rotation[2] },
      size: { w: b.size[0] * k, h: b.size[1] * k, d: b.size[2] * k },
      color: '#b9bcc0', finish: 'soft-plastic'
    }
    try {
      await dress(o, b.look, k, whole, built.meshes[b.mesh].cloth, soft, (s) => warnings.add(s))
    } catch (err) {
      throw new Error(`${b.name}: ${(err as Error).message}`)
    }
    made.push([o.id, print(o)])
    Object.assign(o, kept.get(b.name))
    objects.push(o)
  }
  // The user may have deleted or undone the group while the script ran.
  if (old && !old.scene.getGroup(id)) throw new Error('The group was deleted while it was being built.')
  const build: BuildData = {
    code, seed, sizes: built.sizes, scale: k, origin, made, ...(Object.keys(fonts).length ? { fonts } : {}), ...(soft !== undefined ? { edge: soft } : {})
  }
  const scene = old?.scene ?? ensureScene()
  const name = spec.name?.trim().slice(0, 80) || old?.group.name || 'Built object'
  sceneEdit(scene, old ? `Rebuild ${name.toLowerCase()}` : `Build ${name.toLowerCase()}`, () => {
    if (old) {
      for (const [gone] of was!.made) if (scene.hasNode(gone)) scene.removeNode(gone)
      scene.updateGroup(id, { name, build, ...(spec.x !== undefined || spec.y !== undefined || spec.z !== undefined ? { position: { x: spec.x ?? old.group.position.x, y: spec.y ?? old.group.position.y, z: spec.z ?? old.group.position.z } } : {}) })
    } else scene.addGroup({ id, name, position: { ...base }, pivot: { ...base }, rotation: { x: 0, y: 0, z: 0 }, scale: 1, build })
    for (const g of groups) scene.addGroup(g)
    for (const o of objects) scene.addObject(o)
  })
  selectNode(id)
  scene.render()
  const r = (v: number): number => Math.round(v * 100) / 100
  const parts = new Map<string, BuildResult['parts'][number]>()
  objects.forEach((o, i) => {
    const key = built.objects[i].group ?? o.name, p = parts.get(key)
    if (p) p.count = (p.count ?? 1) + 1
    else parts.set(key, { name: key, id: built.objects[i].group ? sub.get(key) : o.id, w: r(o.size.w), h: r(o.size.h), d: r(o.size.d) })
  })
  return {
    id, name, seed, sizes: built.sizes, triangles: built.triangles, width: r(extent[0] * k), height: r(extent[1] * k), depth: r(extent[2] * k), scale: Math.round(k * 1e4) / 1e4,
    parts: [...parts.values()], notes: built.notes,
    warnings: [...warnings, ...(built.loose.length ? [`Touching nothing: ${built.loose.join(', ')}.`] : [])]
  }
}
