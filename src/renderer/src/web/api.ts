// Web export for the AI bridge (MCP tool export_web_sidebar). Inputs are
// validated here; problems are raised as WebExportError with a message the AI
// can act on.

import type { WEB_ICON_MOTIONS } from '@shared/protocol'
import { parseColor, toHex } from '../engine/color'
import type { Layer } from '../engine/layer'
import {
  ICON_MOTIONS, SIDEBAR_DEFAULTS, WebExportError, buildSidebar, candidateLayers, writeBundle,
  type IconMotion, type SidebarItem, type SidebarPanel
} from './sidebar'

// The MCP schema lists these names too; fail the build if the lists drift.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const motionsInSync: Same<(typeof WEB_ICON_MOTIONS)[number], IconMotion> = true
void motionsInSync

type Params = Record<string, unknown>

const fail = (msg: string): never => {
  throw new WebExportError(msg)
}

function int(v: unknown, field: string, min: number, max: number, fallback: number): number {
  if (v === undefined || v === null) return fallback
  const n = Number(v)
  if (!Number.isFinite(n)) fail(`${field} must be a number.`)
  return Math.round(Math.min(max, Math.max(min, n)))
}

interface ItemInput {
  layer?: unknown
  layers?: unknown
  label?: unknown
  href?: unknown
  active?: unknown
  panel?: unknown
  motion?: unknown
}

const MOTION_NAMES = ICON_MOTIONS.map((m) => m.id).join(', ')

function motionFrom(raw: unknown, where: string): IconMotion | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!ICON_MOTIONS.some((m) => m.id === raw)) fail(`${where} must be one of: ${MOTION_NAMES}.`)
  return raw as IconMotion
}

const words = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** The panel of items[i], or undefined when it has none. */
function panelFrom(raw: unknown, i: number): SidebarPanel | undefined {
  if (raw === undefined || raw === null) return undefined
  const where = `items[${i}].panel`
  if (typeof raw !== 'object' || Array.isArray(raw)) fail(`${where} must be an object like { "title": "Projects", "links": [{ "label": "All projects", "href": "/projects.html" }] }.`)
  const p = raw as { title?: unknown; links?: unknown }
  if (!Array.isArray(p.links) || p.links.length === 0) fail(`${where}.links must list at least one link. Leave "panel" out for a plain link.`)
  const links = (p.links as unknown[]).map((entry, j) => {
    const l = (typeof entry === 'string' ? { label: entry } : entry ?? {}) as { label?: unknown; href?: unknown; note?: unknown }
    const label = words(l.label)
    if (!label) fail(`${where}.links[${j}] needs a "label".`)
    const note = words(l.note)
    return { label, href: words(l.href) || '#', ...(note ? { note } : {}) }
  })
  return { title: words(p.title), links }
}

/**
 * Renders the sidebar and writes it into `p.folder`. `resolveLayer` turns a
 * layer id, name or index into a layer (and throws when there is none).
 */
export async function exportSidebarToFolder(p: Params, resolveLayer: (ref: unknown) => Layer): Promise<Record<string, unknown>> {
  const folder = String(p.folder ?? '').trim()
  if (!folder) fail('folder is required: the folder to write the sidebar into.')

  let active = 0
  let items: SidebarItem[]
  // One entry of "items" or "socials" as the layers, name and address it stands for.
  const entry = (it: ItemInput, where: string): SidebarItem => {
    const refs = it.layers !== undefined ? it.layers : it.layer !== undefined ? [it.layer] : null
    if (!Array.isArray(refs) || refs.length === 0) fail(`${where} needs "layer" (one layer) or "layers" (several drawn together as one icon).`)
    const layers = (refs as unknown[]).map(resolveLayer)
    const motion = motionFrom(it.motion, `${where}.motion`)
    return {
      layers,
      label: typeof it.label === 'string' && it.label.trim() ? it.label.trim() : layers[layers.length - 1].name,
      href: typeof it.href === 'string' && it.href.trim() ? it.href.trim() : '#',
      ...(motion ? { motion } : {})
    }
  }
  let socials: SidebarItem[] = []
  if (p.socials !== undefined) {
    if (!Array.isArray(p.socials)) fail('socials must be a list like [{ "layer": "Discord", "href": "https://discord.gg/..." }].')
    socials = (p.socials as ItemInput[]).map((it, i) => entry(it, `socials[${i}]`))
  }
  const inFooter = new Set(socials.flatMap((s) => s.layers))
  if (p.items === undefined) {
    items = candidateLayers()
      .filter((c) => !c.backdrop && !inFooter.has(c.layer))
      .map((c) => ({ layers: [c.layer], label: c.layer.name, href: '#' }))
    if (items.length === 0) fail('No layer can become a sidebar item yet. Put each icon on its own visible layer (a 3D layer per icon works best), then export again.')
  } else {
    if (!Array.isArray(p.items) || p.items.length === 0) fail('items must be a list with at least one entry.')
    items = (p.items as ItemInput[]).map((it, i) => {
      if (it.active === true) active = i
      const panel = panelFrom(it.panel, i)
      return { ...entry(it, `items[${i}]`), ...(panel ? { panel } : {}) }
    })
  }

  const motion = motionFrom(p.motion, 'motion') ?? SIDEBAR_DEFAULTS.motion
  const side = p.side ?? SIDEBAR_DEFAULTS.side
  if (side !== 'left' && side !== 'right') fail('side must be "left" or "right".')
  let accent = SIDEBAR_DEFAULTS.accent
  if (p.accent !== undefined) {
    const c = typeof p.accent === 'string' ? parseColor(p.accent) : null
    if (!c) fail(`accent: "${String(p.accent)}" is not a color. Use a CSS color such as "#ff5a36".`)
    accent = toHex({ ...c!, a: 1 })
  }
  const iconPx = int(p.icon_size, 'icon_size', 48, 320, SIDEBAR_DEFAULTS.iconPx)

  const bundle = await buildSidebar({
    items,
    socials,
    lean: int(p.lean, 'lean', -30, 30, 0),
    active,
    title: typeof p.title === 'string' ? p.title : '',
    accent,
    side: side as 'left' | 'right',
    iconPx,
    frames: int(p.frames, 'frames', 2, 72, SIDEBAR_DEFAULTS.frames),
    motion,
    straighten: p.straighten !== false
  })
  const preview = await writeBundle(folder, bundle)

  const soft = bundle.icons.filter((i) => i.sourcePx < iconPx * 0.75)
  return {
    folder,
    preview,
    files: bundle.files.map((f) => f.path),
    icons: bundle.icons.map((i) => ({
      label: i.label,
      file: i.file,
      frames: i.frames,
      kilobytes: Math.round(i.bytes / 1024),
      motion: i.motion,
      size_on_canvas: i.sourcePx
    })),
    how_to_use:
      'Open index.html in a browser to preview the bar and read the install steps. On a site: copy sidebar.css, sidebar.js and the icons folder, link the two files, and paste the <nav class="sxbar"> markup from index.html. Light and dark follow the system theme, or data-theme="dark" / "light" on <html>. A link given a "panel" opens it beside the bar when pressed.',
    ...(soft.length
      ? { note: `${soft.map((i) => `"${i.label}"`).join(', ')} ${soft.length === 1 ? 'is' : 'are'} smaller on the canvas than the ${iconPx}px sprite frame, so ${soft.length === 1 ? 'it was' : 'they were'} enlarged and may look soft. Draw icons at least ${iconPx}px wide, or lower icon_size.` }
      : {})
  }
}
