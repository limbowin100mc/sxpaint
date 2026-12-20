// Exports the picture as a website sidebar. Every item of the bar is one layer
// (or a few layers drawn together): it is rendered frame by frame into a
// sprite sheet, so the 3D look and the animation survive on a web page with
// nothing but an image. template.ts supplies the HTML, CSS and JavaScript.

import { editor } from '../engine/editor'
import { createCanvas, ctx2d, unionRect, type Point, type Rect } from '../engine/geom'
import type { Layer } from '../engine/layer'
import { isEmptyMotion, restPose, samplePose } from '../motion/model'
import { contentBounds, drawPosed } from '../motion/render'
import { isSceneLayer, type SceneLayer } from '../three/scene-layer'
import type { Vec3 } from '../three/types'
import { demoPage, sidebarCss, sidebarJs, type BarConfig, type BarItem, type BarLink, type BarSocial } from './template'

/** How an icon moves when its layer has no animation of its own. */
export type IconMotion = 'auto' | 'wobble' | 'spin' | 'still'

export const ICON_MOTIONS: { id: IconMotion; label: string; note: string }[] = [
  { id: 'auto', label: 'Automatic', note: 'Animated layers play their own animation. Other 3D icons rock from side to side.' },
  { id: 'wobble', label: 'Rock', note: '3D icons rock from side to side, so their depth shows.' },
  { id: 'spin', label: 'Spin', note: '3D icons make a full turn.' },
  { id: 'still', label: 'Still', note: 'No frames are rendered. Icons only lift and shake a little.' }
]

/** A panel that slides out beside the bar when its link is pressed. */
export interface SidebarPanel {
  /** Heading of the panel; empty uses the link's label. */
  title: string
  links: BarLink[]
}

export interface SidebarItem {
  /** Drawn together, bottom first, as one icon. */
  layers: Layer[]
  label: string
  href: string
  /** Leave out for a plain link. */
  panel?: SidebarPanel
  /** How this icon moves, when it should differ from the rest. */
  motion?: IconMotion
}

/**
 * Reads panel links typed one per line: "Label | /address | note". The address
 * and the note are optional.
 */
export function parsePanelLinks(typed: string): BarLink[] {
  const links: BarLink[] = []
  for (const line of typed.split('\n')) {
    const [label, href, note] = line.split('|').map((part) => part.trim())
    if (label) links.push({ label, href: href || '#', ...(note ? { note } : {}) })
  }
  return links
}

export interface SidebarOptions {
  items: SidebarItem[]
  /** Icons for a row of social links that goes in the site's footer. */
  socials?: SidebarItem[]
  /** Index of the item marked as the current page. */
  active: number
  title: string
  /** Any CSS color. */
  accent: string
  side: 'left' | 'right'
  /** Pixel size of one sprite frame. */
  iconPx: number
  /** Frames per animated icon. */
  frames: number
  motion: IconMotion
  /** Render every 3D icon as if it sat in the middle of the canvas, so all share one viewing angle. */
  straighten: boolean
  /** Tips every 3D icon toward the viewer by this many degrees, in every frame. */
  lean?: number
  onProgress?: (done: number) => void
  signal?: AbortSignal
}

export const SIDEBAR_DEFAULTS = {
  accent: '#ff5a36',
  iconPx: 128,
  frames: 36,
  motion: 'auto' as IconMotion,
  straighten: true,
  side: 'left' as const
}

export interface BundleFile {
  /** Path inside the export folder, with forward slashes. */
  path: string
  bytes: Uint8Array
}

export interface IconReport {
  label: string
  file: string
  frames: number
  bytes: number
  motion: 'timeline' | 'wobble' | 'spin' | 'still'
  /** How large the icon is on the canvas, in pixels. Smaller than the sprite frame means it was enlarged. */
  sourcePx: number
}

export interface SidebarBundle {
  files: BundleFile[]
  icons: IconReport[]
}

/** A problem with what was asked for, worded for whoever asked. */
export class WebExportError extends Error {}

const WOBBLE_SECONDS = 1.5
const SPIN_SECONDS = 1.6
const TAU = Math.PI * 2

// ── Choosing layers ───────────────────────────────────────────────────────

export interface Candidate {
  layer: Layer
  bounds: Rect
  /** Fills the canvas, so it is probably a backdrop rather than an icon. */
  backdrop: boolean
}

/**
 * Layers that could be sidebar items, in the order they are laid out on the
 * canvas, read like a page: row by row from the top, each row from the left.
 * A column or a single row are the plain cases of that. Stacked on one spot,
 * the order is the Layers panel's, top first.
 */
export function candidateLayers(): Candidate[] {
  const found: Candidate[] = []
  for (let i = editor.layers.length - 1; i >= 0; i--) {
    const layer = editor.layers[i]
    if (!layer.visible || layer.paper) continue
    const bounds = contentBounds(layer)
    if (!bounds) continue
    found.push({ layer, bounds, backdrop: bounds.w >= layer.width * 0.95 && bounds.h >= layer.height * 0.95 })
  }
  const cx = (c: Candidate): number => c.bounds.x + c.bounds.w / 2
  const cy = (c: Candidate): number => c.bounds.y + c.bounds.h / 2
  const span = (of: (c: Candidate) => number): number => (found.length ? Math.max(...found.map(of)) - Math.min(...found.map(of)) : 0)
  const spanX = span(cx), spanY = span(cy)
  if (spanX < 8 && spanY < 8) return found
  // Icons whose middles are within half an icon's height of each other share a row.
  const icons = found.filter((c) => !c.backdrop)
  const heights = (icons.length ? icons : found).map((c) => c.bounds.h).sort((a, b) => a - b)
  const reach = heights[Math.floor(heights.length / 2)] / 2
  const rows: Candidate[][] = []
  for (const c of found.map((c, i) => ({ c, i })).sort((a, b) => cy(a.c) - cy(b.c) || a.i - b.i).map((x) => x.c)) {
    const row = rows[rows.length - 1]
    if (row && cy(c) - cy(row[0]) <= reach) row.push(c)
    else rows.push([c])
  }
  return rows.flatMap((row) => row.map((c, i) => ({ c, i })).sort((a, b) => cx(a.c) - cx(b.c) || a.i - b.i).map((x) => x.c))
}

// ── Planning frames ───────────────────────────────────────────────────────

interface Frame {
  /** Timeline time, seconds. */
  t: number
  /** Extra turn of the item's 3D objects as one piece, radians. */
  yaw: number
  pitch: number
}

interface Plan {
  frames: Frame[]
  /** Length of one loop; 0 for a still icon. */
  seconds: number
  kind: IconReport['motion']
}

interface Prepared {
  item: SidebarItem
  plan: Plan
  /** Shared center of the item's 3D objects (world units); null without 3D. */
  pivot: Vec3 | null
  straighten: boolean
  /** Radians. */
  lean: number
  /** Where the pivot shows on the canvas, per 3D layer. */
  home: Map<Layer, Point>
}

function sceneOf(layer: Layer): SceneLayer | null {
  return layer.kind === '3d' && isSceneLayer(layer.scene) && layer.scene.objects.length > 0 ? layer.scene : null
}

function turnAt(kind: 'wobble' | 'spin' | null, u: number): { yaw: number; pitch: number } {
  // Both start and end at rest, so the loop closes and frame 0 is the icon as drawn.
  if (kind === 'wobble') return { yaw: 0.44 * Math.sin(TAU * u), pitch: 0.13 * Math.sin(2 * TAU * u) }
  // Eases in and out of the turn: more frames near rest, where the eye lingers.
  if (kind === 'spin') return { yaw: TAU * u - Math.sin(TAU * u), pitch: 0 }
  return { yaw: 0, pitch: 0 }
}

function planFrames(item: SidebarItem, o: SidebarOptions): Plan {
  const still: Plan = { frames: [{ t: 0, yaw: 0, pitch: 0 }], seconds: 0, kind: 'still' }
  const motion = item.motion ?? o.motion
  if (motion === 'still') return still
  const animated = item.layers.some((l) => !isEmptyMotion(l.motion))
  const solid = item.layers.some((l) => sceneOf(l))
  const turn = motion === 'auto' ? (!animated && solid ? 'wobble' : null) : solid ? motion : null
  if (!animated && !turn) return still
  const n = Math.max(2, Math.round(o.frames))
  const duration = editor.motion.duration
  const frames = Array.from({ length: n }, (_, i): Frame => {
    // A loop's last frame would repeat its first, so the frames stop one short.
    const u = i / n
    return { t: animated ? u * duration : 0, ...turnAt(turn, u) }
  })
  return { frames, seconds: animated ? duration : turn === 'spin' ? SPIN_SECONDS : WOBBLE_SECONDS, kind: turn ?? 'timeline' }
}

function prepare(item: SidebarItem, o: SidebarOptions): Prepared {
  const plan = planFrames(item, o)
  const scenes = item.layers.map(sceneOf).filter((s): s is SceneLayer => !!s)
  let pivot: Vec3 | null = null
  if (scenes.length) {
    const min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -Infinity, y: -Infinity, z: -Infinity }
    for (const s of scenes) {
      const b = s.worldBounds()
      if (!b) continue
      for (const k of ['x', 'y', 'z'] as const) {
        min[k] = Math.min(min[k], b.min[k])
        max[k] = Math.max(max[k], b.max[k])
      }
    }
    if (Number.isFinite(min.x)) pivot = { x: (min.x + max.x) / 2, y: (min.y + max.y) / 2, z: (min.z + max.z) / 2 }
  }
  const home = new Map<Layer, Point>()
  if (pivot) for (const s of scenes) home.set(s.layer, s.worldToDoc(pivot))
  return { item, plan, pivot, straighten: o.straighten, lean: ((o.lean ?? 0) * Math.PI) / 180, home }
}

// ── Drawing one frame ─────────────────────────────────────────────────────

const scratch = new WeakMap<Layer, { raw: HTMLCanvasElement; placed: HTMLCanvasElement }>()

function buffers(layer: Layer): { raw: HTMLCanvasElement; placed: HTMLCanvasElement } {
  let b = scratch.get(layer)
  if (!b || b.raw.width !== layer.width || b.raw.height !== layer.height) {
    b = { raw: createCanvas(layer.width, layer.height), placed: createCanvas(layer.width, layer.height) }
    scratch.set(layer, b)
  }
  return b
}

/** The 3D layer as it looks in this frame, without the shadow it casts on the canvas. */
function renderScene(layer: Layer, scene: SceneLayer, spin: number, f: Frame, p: Prepared): HTMLCanvasElement {
  const b = buffers(layer)
  const orbit = p.pivot ? { yaw: f.yaw, pitch: f.pitch, lean: p.lean, pivot: p.pivot, center: p.straighten } : undefined
  scene.renderPosed(b.raw, { spin, orbit, ground: false, final: true })
  const home = p.home.get(layer)
  if (!orbit?.center || !home) return b.raw
  // It was rendered in the middle of the view; put it back where it sits on the canvas.
  const c = ctx2d(b.placed)
  c.clearRect(0, 0, layer.width, layer.height)
  c.drawImage(b.raw, Math.round(home.x - layer.width / 2), Math.round(home.y - layer.height / 2))
  return b.placed
}

/** Draws the item at one frame, in document coordinates. `scale` is the output scale. */
function drawItem(ctx: CanvasRenderingContext2D, p: Prepared, f: Frame, scale: number): void {
  for (const layer of p.item.layers) {
    const pose = layer.motion ? samplePose(layer.motion, f.t, editor.motion, layer.width, layer.height) : restPose()
    const scene = sceneOf(layer)
    drawPosed(ctx, layer, scene ? renderScene(layer, scene, pose.spin3d, f, p) : layer.canvas, pose, scale)
  }
}

// ── Sprite sheets ─────────────────────────────────────────────────────────

const PROBE = 256

/**
 * Lets the interface repaint between frames. A message, not a timer: timers
 * run once a second while the window is in the background, which is where it
 * is when an AI is driving the app.
 */
function breathe(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
    channel.port2.postMessage(null)
  })
}

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError')
}

/** Everything the item covers over the whole loop, in document pixels. */
async function coverage(p: Prepared, tickFrame: () => Promise<void>): Promise<Rect | null> {
  const w = editor.width, h = editor.height
  const k = Math.min(1, PROBE / Math.max(w, h))
  const pw = Math.max(1, Math.ceil(w * k)), ph = Math.max(1, Math.ceil(h * k))
  const probe = createCanvas(pw, ph)
  const ctx = ctx2d(probe, true)
  let all: Rect | null = null
  for (const f of p.plan.frames) {
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, pw, ph)
    ctx.setTransform(k, 0, 0, k, 0, 0)
    drawItem(ctx, p, f, k)
    const d = ctx.getImageData(0, 0, pw, ph).data
    let x0 = pw, y0 = ph, x1 = -1, y1 = -1
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        if (d[(y * pw + x) * 4 + 3] > 8) {
          if (x < x0) x0 = x
          if (x > x1) x1 = x
          if (y < y0) y0 = y
          if (y > y1) y1 = y
        }
      }
    }
    if (x1 >= 0) all = unionRect(all, { x: (x0 - 1) / k, y: (y0 - 1) / k, w: (x1 - x0 + 3) / k, h: (y1 - y0 + 3) / k })
    await tickFrame()
  }
  return all
}

async function webp(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/webp', 0.92))
  if (!blob) throw new Error('The sprite sheet could not be encoded as WebP.')
  return new Uint8Array(await blob.arrayBuffer())
}

function slug(label: string, used: Set<string>): string {
  const base = label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'icon'
  let name = base
  for (let n = 2; used.has(name); n++) name = `${base}-${n}`
  used.add(name)
  return name
}

/**
 * The color an icon is mostly made of, as "#rrggbb": its vivid pixels count
 * for more than its greys and whites, so a blue bubble with white dots is blue.
 */
function dominantColor(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): string {
  const d = ctx.getImageData(x, y, size, size).data
  const sum = [0, 0, 0]
  const plain = [0, 0, 0]
  let weight = 0, count = 0
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3] / 255
    if (a < 0.5) continue
    const hi = Math.max(d[i], d[i + 1], d[i + 2]), lo = Math.min(d[i], d[i + 1], d[i + 2])
    const vivid = hi ? (hi - lo) / hi : 0
    const w = vivid * vivid * a
    for (let c = 0; c < 3; c++) {
      sum[c] += d[i + c] * w
      plain[c] += d[i + c]
    }
    weight += w
    count++
  }
  if (count === 0) return '#808080'
  // An icon with next to no color in it (black, white, grey) gets a middle grey, which shows on light and dark alike.
  if (weight / count <= 0.02) return '#8a90a2'
  return '#' + sum.map((v) => Math.round(v / weight).toString(16).padStart(2, '0')).join('')
}

/** Renders every item and assembles the files of the sidebar. Nothing is written yet. */
export async function buildSidebar(o: SidebarOptions): Promise<SidebarBundle> {
  if (o.items.length === 0) throw new WebExportError('The sidebar needs at least one item. Put each icon on its own layer.')
  editor.commitPending()
  const px = Math.round(o.iconPx)
  const socialCount = o.socials?.length ?? 0
  const prepared = [...o.items, ...(o.socials ?? [])].map((item) => prepare(item, o))
  // Two passes over each icon: one to find what it covers, one to draw it.
  const total = prepared.reduce((n, p) => n + p.plan.frames.length * 2, 0)
  let done = 0
  const tickFrame = async (): Promise<void> => {
    done++
    o.onProgress?.(done / total)
    aborted(o.signal)
    if (done % 4 === 0) await breathe()
  }

  const files: BundleFile[] = []
  const icons: IconReport[] = []
  const bar: BarItem[] = []
  const socials: BarSocial[] = []
  const used = new Set<string>()
  for (const p of prepared) {
    const social = prepared.indexOf(p) >= prepared.length - socialCount
    const label = p.item.label.trim() || p.item.layers[0].name
    const cover = await coverage(p, tickFrame)
    if (!cover) throw new WebExportError(`"${label}" has nothing to show: its layer is empty. Draw the icon first, or leave that layer out.`)
    // A square around the icon, with a little air so nothing touches the edge.
    const side = Math.max(cover.w, cover.h) * 1.08
    const left = cover.x + cover.w / 2 - side / 2, top = cover.y + cover.h / 2 - side / 2
    const k = px / side
    const n = p.plan.frames.length
    const cols = Math.ceil(Math.sqrt(n)), rows = Math.ceil(n / cols)
    const sheet = createCanvas(cols * px, rows * px)
    const ctx = ctx2d(sheet)
    for (let i = 0; i < n; i++) {
      const x = (i % cols) * px, y = Math.floor(i / cols) * px
      ctx.save()
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.beginPath()
      ctx.rect(x, y, px, px)
      ctx.clip()
      ctx.setTransform(k, 0, 0, k, x - left * k, y - top * k)
      drawItem(ctx, p, p.plan.frames[i], k)
      ctx.restore()
      await tickFrame()
    }
    const tint = dominantColor(ctx, 0, 0, px)
    const bytes = await webp(sheet)
    const id = slug(label, used)
    const file = `icons/${id}.webp`
    const panel = p.item.panel?.links.length ? { title: p.item.panel.title.trim() || label, links: p.item.panel.links } : undefined
    files.push({ path: file, bytes })
    icons.push({ label, file, frames: n, bytes: bytes.length, motion: p.plan.kind, sourcePx: Math.round(side) })
    const drawn = {
      id,
      label,
      href: p.item.href.trim() || '#',
      sheet: file,
      frames: n,
      cols,
      rows,
      fps: p.plan.seconds > 0 ? +(n / p.plan.seconds).toFixed(2) : 0,
      tint
    }
    if (social) socials.push(drawn)
    else bar.push({ ...drawn, ...(panel ? { panel } : {}) })
  }

  const config: BarConfig = {
    title: o.title,
    accent: o.accent,
    side: o.side,
    items: bar,
    socials,
    active: Math.max(0, Math.min(bar.length - 1, o.active)),
    iconPx: px
  }
  const utf8 = new TextEncoder()
  files.unshift(
    { path: 'index.html', bytes: utf8.encode(demoPage(config)) },
    { path: 'sidebar.css', bytes: utf8.encode(sidebarCss(config)) },
    { path: 'sidebar.js', bytes: utf8.encode(sidebarJs()) }
  )
  return { files, icons }
}

/** Joins a folder and a bundle path with the platform's separator. */
export function inFolder(folder: string, path: string): string {
  const sep = window.sxpaint?.platform === 'win32' ? '\\' : '/'
  return `${folder.replace(/[\\/]+$/, '')}${sep}${path.split('/').join(sep)}`
}

/** Writes the bundle into `folder` (created if missing). Returns the preview page's path. */
export async function writeBundle(folder: string, bundle: SidebarBundle): Promise<string> {
  const api = window.sxpaint
  if (!api) throw new Error('Exporting needs the sxpaint desktop app.')
  for (const f of bundle.files) await api.writeFile(inFolder(folder, f.path), f.bytes)
  return inFolder(folder, 'index.html')
}
