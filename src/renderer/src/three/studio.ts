// The studio: light, floor, wall and cameras round what is on a 3D layer in
// one call (set_studio), and every side of it on one sheet (render_views).

import { Vector3 } from 'three'
import { editor } from '../engine/editor'
import { createCanvas, ctx2d, newId } from '../engine/geom'
import { Layer } from '../engine/layer'
import type { Progress } from './render-job'
import type { SceneLayer } from './scene-layer'
import { activeScene, allScenes, sceneEdit } from './state'
import { cleanBoxes, FLOOR_NAME, studioLight, studioLook, studioPath, STUDIO_KINDS, type StudioKind } from './studio-light'
import type { ObjectData, Vec3, ViewState } from './types'
import { viewDistance } from './transform-math'

export { FLOOR_NAME }
const WALL_NAME = 'Studio wall'
const DEG = Math.PI / 180

export const sceneOf = (layer?: string): SceneLayer => {
  const s = layer ? allScenes().find((x) => x.layer.id === layer) : (activeScene() ?? allScenes()[0])
  if (!s) throw new Error(layer ? `There is no 3D layer with id "${layer}".` : 'There is no 3D layer. Make something first.')
  return s
}

/** What is being shown: everything visible but the studio's own floor. */
export const subjects = (scene: SceneLayer): ObjectData[] => scene.objects.filter((o) => o.visible !== false && o.name !== FLOOR_NAME)

// ── Views ──────────────────────────────────────────────────────────────────

/** The usual views, and the lens each is best through. */
export const VIEWS: Record<string, { yaw: number; pitch: number; lens: number; label: string; close?: number }> = {
  hero: { yaw: -32, pitch: 11, lens: 70, label: 'Hero' },
  front: { yaw: 0, pitch: 3, lens: 85, label: 'Front' },
  side: { yaw: 90, pitch: 4, lens: 85, label: 'Side' },
  left: { yaw: -90, pitch: 4, lens: 85, label: 'Left' },
  back: { yaw: 180, pitch: 6, lens: 85, label: 'Back' },
  back_hero: { yaw: 146, pitch: 14, lens: 70, label: 'Back, angled' },
  top: { yaw: 0, pitch: 80, lens: 85, label: 'Top' },
  low: { yaw: 28, pitch: -4, lens: 40, label: 'Low' },
  close: { yaw: -22, pitch: 14, lens: 100, label: 'Close-up', close: 0.3 }
}
export const SHEET = ['hero', 'front', 'side', 'back_hero', 'top', 'close']

type Boxed = { center: Vec3; size: { w: number; h: number; d: number } }

/**
 * A view from a direction with a box filling the frame. `fill` is the share
 * of the frame it takes; `aspect` is the picture's width over its height.
 */
export function frameView(b: Boxed, dir: { yaw: number; pitch: number; lens?: number; roll?: number }, canvas: { w: number; h: number }, fill = 0.84, points?: Float32Array): ViewState {
  const lens = dir.lens ?? 70, ty = 12 / lens, tx = (ty * canvas.w) / canvas.h
  const yaw = dir.yaw * DEG, pitch = Math.max(-85, Math.min(85, dir.pitch)) * DEG
  const right = [Math.cos(yaw), 0, -Math.sin(yaw)], back = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)]
  const up = [-Math.sin(yaw) * Math.sin(pitch), Math.cos(pitch), -Math.cos(yaw) * Math.sin(pitch)]
  let pts = points
  if (!pts?.length) {
    const corners: number[] = []
    for (const sx of [-0.5, 0.5]) for (const sy of [-0.5, 0.5]) for (const sz of [-0.5, 0.5]) corners.push(sx * b.size.w, sy * b.size.h, sz * b.size.d)
    pts = new Float32Array(corners)
  }
  // The camera steps back until all of it fits, and aims at the middle of what it sees.
  let r = 1, ox = 0, oy = 0
  for (let pass = 0; pass < 6; pass++) {
    r = 1
    for (let i = 0; i < pts.length; i += 3) {
      const dot = (v: number[]): number => pts[i] * v[0] + pts[i + 1] * v[1] + pts[i + 2] * v[2], near = dot(back)
      r = Math.max(r, Math.abs(dot(right) - ox) / (tx * fill) + near, Math.abs(dot(up) - oy) / (ty * fill) + near)
    }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
    for (let i = 0; i < pts.length; i += 3) {
      const dot = (v: number[]): number => pts[i] * v[0] + pts[i + 1] * v[1] + pts[i + 2] * v[2], far = Math.max(1e-3, r - dot(back)), x = (dot(right) - ox) / far, y = (dot(up) - oy) / far
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
    }
    ox += ((x0 + x1) / 2) * r
    oy += ((y0 + y1) / 2) * r
  }
  // World directions; document y runs down.
  const at = { x: b.center.x + right[0] * ox + up[0] * oy, y: b.center.y - (right[1] * ox + up[1] * oy), z: b.center.z + right[2] * ox + up[2] * oy }
  const base: ViewState = { yaw: dir.yaw, pitch: dir.pitch, lens }
  return { ...base, zoom: Math.max(0.05, Math.min(20, viewDistance(canvas.h, base) / r)), panX: at.x - canvas.w / 2, panY: at.y - canvas.h / 2, panZ: at.z, ...(dir.roll ? { roll: dir.roll } : {}) }
}

/** Points on some objects, from the middle of their box: enough of them to frame by. */
function outlineOf(scene: SceneLayer, ids: string[], b: Boxed): Float32Array {
  const parts = scene.exportParts(new Set(ids), 20_000), out: number[] = [], v = new Vector3(), mid = scene.docToWorld(b.center.x, b.center.y, b.center.z)
  const each = Math.max(60, Math.floor(6000 / Math.max(1, parts.length)))
  for (const { geometry: g, world } of parts) {
    const pos = g.getAttribute('position'), step = Math.max(1, Math.floor(pos.count / each))
    for (let i = 0; i < pos.count; i += step) { v.fromBufferAttribute(pos, i).applyMatrix4(world).sub(mid); out.push(v.x, v.y, v.z) }
  }
  return new Float32Array(out)
}

export interface ViewSpec {
  name?: string
  yaw?: number
  pitch?: number
  lens?: number
  roll?: number
  /** Share of the frame the target takes. */
  fill?: number
  /** An object or group (id or name) to aim at instead of everything. */
  at?: string
  /** A camera object's id. */
  camera?: string
  /** Depth of field: how far a point at a great distance spreads, as a share of the picture's height. */
  blur?: number
  /** What is sharp: an object or group (id or name). Otherwise the middle of what the view looks at. */
  focus?: string
}

/** The part a close-up is most worth: the one with the most small neighbours. */
function detailOf(scene: SceneLayer, all: Boxed): Boxed {
  const whole = Math.max(all.size.w, all.size.h, all.size.d), list = subjects(scene).map((o) => ({ o, b: scene.nodesBox([o.id]) }))
  const small = list.filter(({ b }) => Math.max(b.size.w, b.size.h, b.size.d) < whole * 0.14)
  const from = small.length ? small : list, reach = whole * 0.16
  let best = from[0].b.center, most = -1
  for (const { b } of from) {
    const near = from.filter((x) => Math.hypot(x.b.center.x - b.center.x, x.b.center.y - b.center.y, x.b.center.z - b.center.z) < reach).length + (b.center.z - all.center.z) / whole
    if (near > most) { most = near; best = b.center }
  }
  return { center: best, size: { w: whole * 0.3, h: whole * 0.3, d: whole * 0.1 } }
}

interface PlannedView { label: string; view: ViewState; lens?: { blur: number; at: Vec3 } }

function lensOf(scene: SceneLayer, s: ViewSpec, box: Boxed | null): Pick<PlannedView, 'lens'> {
  if (s.blur === undefined && s.focus === undefined) return {}
  const blur = s.blur ?? 0.04
  if (typeof blur !== 'number' || !Number.isFinite(blur)) throw new Error('blur must be a number from 0 (all sharp) to 1.')
  if (!(blur > 0)) return {}
  let at = box?.center
  if (s.focus !== undefined || !at) {
    const ids = s.focus === undefined ? subjects(scene).map((o) => o.id) : [...scene.objects, ...scene.groups].filter((n) => n.id === s.focus || n.name.toLowerCase() === String(s.focus).toLowerCase()).map((n) => n.id)
    if (!ids.length) throw new Error(`There is nothing called "${s.focus}" to focus on.`)
    at = scene.nodesBox(ids).center
  }
  return { lens: { blur: Math.min(1, blur), at } }
}

function viewOf(scene: SceneLayer, spec: string | ViewSpec, canvas: { w: number; h: number }): PlannedView {
  const s: ViewSpec = typeof spec === 'string' ? { name: spec } : spec
  const cam = s.camera ?? (typeof spec === 'string' && !VIEWS[spec] ? scene.cameras.find((c) => c.id === spec || c.name.toLowerCase() === spec.toLowerCase())?.id : undefined)
  if (cam) {
    const c = scene.getCamera(cam)
    if (!c) throw new Error(`There is no camera "${cam}".`)
    const { id: _id, name, number: _n, ...view } = c
    return { label: name, view, ...lensOf(scene, s, null) }
  }
  const known = VIEWS[(s.name ?? '').toLowerCase()]
  if (!known && s.yaw === undefined && s.pitch === undefined && !s.at) throw new Error(`There is no view "${s.name}". There are: ${Object.keys(VIEWS).join(', ')}, a camera's name, or { yaw, pitch, lens, at, fill }.`)
  const all = scene.nodesBox(subjects(scene).map((o) => o.id))
  let box: Boxed = all, fill = s.fill ?? 0.84, aim: string[] | null = subjects(scene).map((o) => o.id)
  if (s.at) {
    const ids = [...scene.objects, ...scene.groups].filter((n) => n.id === s.at || n.name.toLowerCase() === s.at!.toLowerCase()).map((n) => n.id)
    if (!ids.length) throw new Error(`There is nothing called "${s.at}" to look at.`)
    box = scene.nodesBox(ids)
    aim = ids
    fill = s.fill ?? 0.6
  } else if (known?.close) {
    box = detailOf(scene, all)
    aim = null
  }
  const dir = { yaw: s.yaw ?? known?.yaw ?? 0, pitch: s.pitch ?? known?.pitch ?? 0, lens: s.lens ?? known?.lens ?? 70, roll: s.roll }
  return { label: known && s.yaw === undefined && s.pitch === undefined && !s.at ? known.label : s.name ?? (s.at ? s.at : `${dir.yaw}° / ${dir.pitch}°`), view: frameView(box, dir, canvas, Math.max(0.05, Math.min(4, fill)), aim ? outlineOf(scene, aim, box) : undefined), ...lensOf(scene, s, box) }
}

// ── The studio ─────────────────────────────────────────────────────────────

export interface StudioSpec {
  layer?: string
  kind?: StudioKind
  /** Another seed hangs the lights a little differently. */
  seed?: number
  /** One rim light in this colour. */
  accent?: string
  turn?: number
  /** Own soft boxes instead of the studio's. */
  boxes?: unknown
  exposure?: number
  floor?: boolean
  wall?: boolean
  cameras?: boolean
}

function drawWall(ctx: CanvasRenderingContext2D, w: number, h: number, [mid, edge]: [string, string]): void {
  const g = ctx.createRadialGradient(w / 2, h * 0.46, 0, w / 2, h * 0.46, Math.hypot(w, h) * 0.56)
  g.addColorStop(0, mid)
  g.addColorStop(1, edge)
  ctx.fillStyle = g
  ctx.fillRect(0, 0, w, h)
}

export function setStudio(spec: StudioSpec): Record<string, unknown> {
  const scene = sceneOf(spec.layer), kind = spec.kind ?? 'dark'
  if (!STUDIO_KINDS.includes(kind)) throw new Error(`kind must be one of: ${STUDIO_KINDS.join(', ')}.`)
  const list = subjects(scene)
  if (!list.length) throw new Error('There is nothing on this 3D layer to put in a studio.')
  const look = studioLook(kind), hung = studioLight(kind, spec.seed ?? 0, spec.accent), light = spec.boxes === undefined || spec.boxes === null ? hung : { ...hung, boxes: cleanBoxes(spec.boxes) }
  const box = scene.nodesBox(list.map((o) => o.id)), whole = Math.max(box.size.w, box.size.h, box.size.d)
  const canvas = { w: scene.width, h: scene.height }, from = editor.history.index
  sceneEdit(scene, 'Set up studio', () => {
    scene.setLighting({ preset: 'None', shadows: false, intensity: 1, hdri: { path: studioPath(light), rotation: spec.turn ?? 0, intensity: 1, background: false } })
    scene.setRender({ bloom: look.bloom ?? 0, view: look.view, exposure: look.exposure + (spec.exposure ?? 0) })
    for (const o of scene.objects.filter((x) => x.name === FLOOR_NAME)) scene.removeNode(o.id)
    if (spec.floor !== false) {
      const span = whole * 7
      scene.addObject({
        id: newId('obj'), name: FLOOR_NAME, shape: 'plane', locked: true,
        // Just under it, so nothing that stands on the floor shares its surface.
        position: { x: box.center.x, y: box.center.y + box.size.h / 2 + whole * 0.0004, z: box.center.z }, rotation: { x: -Math.PI / 2, y: 0, z: 0 }, size: { w: span, h: span, d: 1 },
        color: look.floor.color, finish: 'matte',
        material: {
          roughness: look.floor.roughness, specular: look.floor.specular,
          // It thins out to nothing before its edge: no horizon, whatever stands behind.
          nodes: {
            nodes: [
              { id: 'far', x: 0, y: 0, type: 'gradient', params: { mode: 'radial' } },
              { id: 'fade', x: 220, y: 0, type: 'ramp', params: { stops: [{ at: 0.12, color: '#000000' }, { at: 0.55, color: '#7a7a7a' }, { at: 0.86, color: '#ffffff' }] } },
              { id: 'out', x: 440, y: 0, type: 'output' }
            ],
            links: [{ from: 'far', to: 'fade', input: 'fac' }, { from: 'fade', to: 'out', input: 'opacity' }]
          }
        }
      } as ObjectData)
    }
    if (spec.cameras !== false) for (const [name, v] of Object.entries(VIEWS)) {
      if (name === 'left' || name === 'back') continue
      const { view } = viewOf(scene, name, canvas), had = scene.cameras.find((c) => c.name === v.label)
      if (had) scene.setCamera(had.id, view)
      else scene.addCamera({ name: v.label, view })
    }
  })
  if (spec.wall !== false) {
    const old = editor.layers.find((l) => l.name === WALL_NAME)
    editor.structural('Studio wall', () => {
      const layer = new Layer(editor.width, editor.height, WALL_NAME)
      drawWall(layer.ctx, layer.width, layer.height, look.wall)
      if (old) editor.layers.splice(editor.layers.indexOf(old), 1, layer)
      else editor.layers.splice(editor.layers.indexOf(scene.layer), 0, layer)
    })
  }
  editor.history.squash(from, 'Set up studio')
  scene.render()
  return {
    kind, layer_id: scene.layer.id, floor: spec.floor !== false, wall: spec.wall !== false,
    cameras: scene.cameras.map((c) => ({ id: c.id, name: c.name })),
    next: 'render_views shows every side; update_3d_camera { id, active: true } looks through one of the cameras.'
  }
}

// ── Every side on one sheet ────────────────────────────────────────────────

export interface ViewsSpec {
  layer?: string
  views?: (string | ViewSpec)[]
  /** Width of each picture. */
  width?: number
  samples?: number
  engine?: 'path' | 'standard'
  columns?: number
  labels?: boolean
}

export interface ViewsPlan { scene: SceneLayer; list: PlannedView[]; spec: ViewsSpec }

export function planViews(spec: ViewsSpec): ViewsPlan {
  const scene = sceneOf(spec.layer)
  if (!subjects(scene).length) throw new Error('There is nothing on this 3D layer to render.')
  const asked = spec.views?.length ? spec.views : SHEET
  if (asked.length > 24) throw new Error('At most 24 views on one sheet.')
  return { scene, list: asked.map((v) => viewOf(scene, v, { w: scene.width, h: scene.height })), spec }
}

/** Renders the views small and lays them out on one sheet. The canvas and its camera are left as they are. */
export async function renderViews({ scene, list, spec }: ViewsPlan, job: Progress): Promise<{ sheet: HTMLCanvasElement; seconds: number; views: string[] }> {
  const t0 = performance.now()
  const w = Math.max(160, Math.min(2560, Math.round(spec.width ?? 460))), h = Math.round((w * scene.height) / scene.width)
  const columns = Math.max(1, Math.min(list.length, spec.columns ?? (list.length <= 2 ? list.length : list.length === 4 ? 2 : 3)))
  const rows = Math.ceil(list.length / columns), bar = spec.labels === false ? 0 : Math.round(w * 0.055), gap = list.length === 1 && !bar ? 0 : Math.round(w * 0.012)
  const sheet = createCanvas(columns * w + (columns + 1) * gap, rows * (h + bar) + (rows + 1) * gap), ctx = ctx2d(sheet)
  ctx.fillStyle = '#101113'
  ctx.fillRect(0, 0, sheet.width, sheet.height)
  ctx.imageSmoothingQuality = 'high'
  // What lies under the 3D layer is behind it from every side.
  const under = editor.layers.slice(0, Math.max(0, editor.layers.indexOf(scene.layer))).filter((l) => l.visible && l.kind !== '3d')
  for (const [i, v] of list.entries()) {
    if (job.signal.aborted) throw new DOMException('Cancelled', 'AbortError')
    job.progress(i / list.length, v.label)
    const pic = await scene.renderView(v.view, { quality: spec.engine ?? 'path', samples: spec.samples ?? 40 }, w, { signal: job.signal, progress: (f) => job.progress((i + f) / list.length, v.label), lens: v.lens })
    const x = gap + (i % columns) * (w + gap), y = gap + Math.floor(i / columns) * (h + bar + gap)
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(x, y, w, h)
    for (const l of under) {
      ctx.globalAlpha = l.opacity
      ctx.drawImage(l.canvas, x, y, w, h)
    }
    ctx.globalAlpha = 1
    ctx.drawImage(pic, x, y, w, h)
    if (bar) {
      ctx.fillStyle = '#b8bcc2'
      ctx.font = `500 ${Math.round(bar * 0.58)}px "Segoe UI", system-ui, sans-serif`
      ctx.textBaseline = 'middle'
      ctx.fillText(v.label, x + 2, y + h + bar / 2)
    }
  }
  return { sheet, seconds: Math.round((performance.now() - t0) / 100) / 10, views: list.map((v) => v.label) }
}
