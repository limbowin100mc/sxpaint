import { cleanCraft } from './craft'
import { cleanGraph } from './nodes'
// Physical materials. A finish is a preset: a full set of physical settings.
// An object's `material` overrides any of them, and its textures paint over
// colour, roughness, metal and relief. Plain data and math here; turning the
// result into three.js materials is renderer.ts's job.

import {
  TEXTURE_CHANNELS, TEXTURE_KINDS,
  type DisplacementData, type Finish, type MaterialData, type TextureChannel, type TextureKind, type TextureLayer
} from './types'

/** Every physical setting, as the renderers take them. */
export interface PhysicalParams {
  roughness: number
  metalness: number
  clearcoat: number
  clearcoatRoughness: number
  sheen: number
  sheenRoughness: number
  /** The sheen's colour; null derives it from the paint (lighter by `sheenLift`). */
  sheenColor: string | null
  sheenLift: number
  transmission: number
  ior: number
  thickness: number
  attenuationColor: string
  attenuationDistance: number
  iridescence: number
  iridescenceIOR: number
  iridescenceRange: [number, number]
  anisotropy: number
  anisotropyRotation: number
  specular: number
  specularColor: string
  /** Subsurface scattering, 0 to 1, how far light goes before it scatters (px), and its deep colour (null: the paint). */
  subsurface: number
  subsurfaceRadius: number
  subsurfaceColor: string | null
  /** Radius hard edges shade as if rounded by, px (path tracer). */
  edge: number
  /** Fast and high-quality renders: how strongly the surroundings show in reflections. */
  envIntensity: number
  /** Light the surface gives off, as the object's glow. */
  emissive: number
}

const BASE: PhysicalParams = {
  roughness: 0.86,
  metalness: 0,
  clearcoat: 0,
  clearcoatRoughness: 0,
  sheen: 0,
  sheenRoughness: 1,
  sheenColor: null,
  sheenLift: 0.5,
  transmission: 0,
  ior: 1.5,
  thickness: 0,
  attenuationColor: '#ffffff',
  attenuationDistance: Infinity,
  iridescence: 0,
  iridescenceIOR: 1.3,
  iridescenceRange: [100, 400],
  anisotropy: 0,
  anisotropyRotation: 0,
  specular: 1,
  specularColor: '#ffffff',
  subsurface: 0,
  subsurfaceRadius: 12,
  subsurfaceColor: null,
  edge: 0,
  envIntensity: 1,
  emissive: 0
}

/** The finishes as presets. These are the settings each finish always rendered with. */
export const FINISH_PRESETS: Record<Finish, PhysicalParams> = {
  matte: { ...BASE },
  gloss: { ...BASE, roughness: 0.28, clearcoat: 1, clearcoatRoughness: 0.06 },
  'dull-metal': { ...BASE, roughness: 0.48, metalness: 1 },
  'polished-metal': { ...BASE, roughness: 0.1, metalness: 1 },
  'satin-metal': { ...BASE, roughness: 0.28, metalness: 1 },
  chrome: { ...BASE, roughness: 0.03, metalness: 1 },
  'soft-plastic': { ...BASE, roughness: 0.42, clearcoat: 0.3, clearcoatRoughness: 0.42, sheen: 0.55, sheenRoughness: 0.45, sheenLift: 0.55 },
  clay: { ...BASE, roughness: 0.78, sheen: 0.9, sheenRoughness: 0.75, sheenLift: 0.35 },
  rubber: { ...BASE, roughness: 0.62, specular: 0.55 },
  velvet: { ...BASE, roughness: 1, sheen: 1, sheenRoughness: 0.3, sheenLift: 0.6 },
  pearl: { ...BASE, roughness: 0.22, clearcoat: 1, clearcoatRoughness: 0.08, iridescence: 1, iridescenceIOR: 1.7, iridescenceRange: [180, 520] },
  glass: { ...BASE, roughness: 0.04, clearcoat: 1, clearcoatRoughness: 0.03, transmission: 1, ior: 1.5, envIntensity: 1.6 },
  glow: { ...BASE, roughness: 0.55, emissive: 2 }
}

/** The settings of `material` that a caller may give, with their ranges. */
const RANGES: Record<string, [number, number]> = {
  roughness: [0, 1],
  metalness: [0, 1],
  clearcoat: [0, 1],
  clearcoatRoughness: [0, 1],
  sheen: [0, 1],
  sheenRoughness: [0, 1],
  transmission: [0, 1],
  ior: [1, 2.333],
  thickness: [0, 100000],
  attenuationDistance: [0.01, 1e9],
  iridescence: [0, 1],
  iridescenceIOR: [1, 2.333],
  anisotropy: [0, 1],
  anisotropyRotation: [-360, 360],
  specular: [0, 1],
  subsurface: [0, 1],
  subsurfaceRadius: [0.1, 100000],
  edge: [0, 1000]
}
const COLORS = ['sheenColor', 'attenuationColor', 'specularColor', 'subsurfaceColor'] as const

/** Names of the physical settings `material` takes, for messages and the tool schema. */
export const MATERIAL_FIELDS = [...Object.keys(RANGES), ...COLORS]

/**
 * Checks and tidies material data from a caller or a file. Numbers are
 * clamped to their range; anything unknown is an error, so typos don't go
 * unnoticed. `color` turns a CSS colour into #rrggbb or throws.
 */
export function cleanMaterial(input: unknown, color: (c: string, field: string) => string): MaterialData | undefined {
  if (input === undefined || input === null) return undefined
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('material must be an object of physical settings.')
  const src = input as Record<string, unknown>
  const out: MaterialData = {}
  for (const [key, value] of Object.entries(src)) {
    if (value === undefined || value === null) continue
    if (key in RANGES) {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`material.${key} must be a number.`)
      const [lo, hi] = RANGES[key]
      ;(out as Record<string, number>)[key] = Math.max(lo, Math.min(hi, value))
    } else if ((COLORS as readonly string[]).includes(key)) {
      if (typeof value !== 'string') throw new Error(`material.${key} must be a colour.`)
      ;(out as Record<string, string>)[key] = color(value, `material.${key}`)
    } else if (key === 'sizeRef') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error('material.sizeRef must be a size in pixels above 0.')
      out.sizeRef = Math.min(1e7, value)
    } else if (key === 'displacement') {
      out.displacement = cleanDisplacement(value)
    } else if (key === 'craft') {
      out.craft = cleanCraft(value, color)
    } else if (key === 'nodes') {
      // null takes a graph off (set_material merges); there is nothing to check.
      if (value !== null) out.nodes = cleanGraph(value, color)
    } else if (key === 'textures') {
      if (!Array.isArray(value)) throw new Error('material.textures must be an array of texture layers.')
      if (value.length > 8) throw new Error('A material takes at most 8 texture layers.')
      const list = value.map((t, i) => cleanTexture(t, i, color))
      if (list.length) out.textures = list
    } else {
      throw new Error(`material has no setting "${key}". It takes: ${MATERIAL_FIELDS.join(', ')}, textures, nodes, displacement, craft.`)
    }
  }
  return Object.keys(out).length ? out : undefined
}

/** Raised detail as a caller or a file gives it, checked. Taking it off is `displacement: null` (set_material merges). */
function cleanDisplacement(input: unknown): DisplacementData {
  const at = 'material.displacement'
  if (typeof input !== 'object' || Array.isArray(input) || !input) throw new Error(`${at} must be an object such as { amount: 12 }, or null to take it off.`)
  const d = input as Record<string, unknown>
  const extra = Object.keys(d).find((k) => !['amount', 'mid', 'detail', 'weld'].includes(k))
  if (extra) throw new Error(`${at} has no setting "${extra}". It takes: amount, mid, detail, weld.`)
  const n = (key: string, lo: number, hi: number): number | undefined => {
    const v = d[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${at}.${key} must be a number.`)
    return Math.max(lo, Math.min(hi, v))
  }
  if (typeof d.amount !== 'number' || !(d.amount > 0)) throw new Error(`${at}.amount must be a height in pixels above 0 (material.displacement: null takes raised detail off).`)
  if (d.weld !== undefined && d.weld !== null && typeof d.weld !== 'boolean') throw new Error(`${at}.weld must be true or false.`)
  const mid = n('mid', 0, 1), detail = n('detail', 0.1, 1000)
  return {
    amount: n('amount', 0.01, 100000)!,
    ...(mid !== undefined ? { mid } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(typeof d.weld === 'boolean' ? { weld: d.weld } : {})
  }
}

function cleanTexture(input: unknown, i: number, color: (c: string, field: string) => string): TextureLayer {
  const at = `material.textures[${i}]`
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`${at} must be an object.`)
  const t = input as Record<string, unknown>
  const kinds = TEXTURE_KINDS.map((k) => k.id)
  const channels = TEXTURE_CHANNELS.map((c) => c.id)
  if (!kinds.includes(t.kind as TextureKind)) throw new Error(`${at}.kind must be one of: ${kinds.join(', ')}.`)
  const channel = t.channel ?? 'color'
  if (!channels.includes(channel as TextureChannel)) throw new Error(`${at}.channel must be one of: ${channels.join(', ')}.`)
  const n = (key: string, lo: number, hi: number): number | undefined => {
    const v = t[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${at}.${key} must be a number.`)
    return Math.max(lo, Math.min(hi, v))
  }
  const out: TextureLayer = { kind: t.kind as TextureKind, channel: channel as TextureChannel }
  const set = (key: keyof TextureLayer, v: number | undefined): void => {
    if (v !== undefined) (out as unknown as Record<string, number>)[key] = v
  }
  set('scale', n('scale', 1, 256))
  set('detail', n('detail', 0, 8))
  set('low', n('low', 0, 1))
  set('high', n('high', 0, 1))
  set('strength', n('strength', 0, 1))
  set('angle', n('angle', -360, 360))
  set('seed', n('seed', 0, 1e6))
  if (t.colors !== undefined) {
    if (!Array.isArray(t.colors) || t.colors.length < 2) throw new Error(`${at}.colors needs at least two colours.`)
    const last = t.colors.length - 1
    out.colors = t.colors.map((c, j) => {
      const stop = typeof c === 'string' ? { color: c } : (c as { at?: unknown; color?: unknown })
      if (typeof stop?.color !== 'string') throw new Error(`${at}.colors[${j}] must be a colour or {at, color}.`)
      const a = typeof stop.at === 'number' && Number.isFinite(stop.at) ? Math.max(0, Math.min(1, stop.at)) : j / last
      return { at: a, color: color(stop.color, `${at}.colors[${j}]`) }
    }).sort((a, b) => a.at - b.at)
  }
  const extra = Object.keys(t).filter((k) => !['kind', 'channel', 'scale', 'detail', 'low', 'high', 'strength', 'angle', 'seed', 'colors'].includes(k))
  if (extra.length) throw new Error(`${at} has no setting "${extra[0]}". It takes: kind, channel, scale, detail, colors, low, high, strength, angle, seed.`)
  return out
}

/**
 * The full physical settings of an object: its finish, then its material's overrides.
 *
 * Glass follows scale: `thickness` and `attenuationDistance` are pixels at the
 * size the object had when they were set (`material.sizeRef`). Given the
 * object's size now (`size`, from glassSize: its sides and the scale of the
 * groups it is in, as drawn at this moment, keyframes included), both are
 * scaled by size / sizeRef, so a glass ball twice as big tints the same, not
 * twice as deep. The stored values never change when the object is scaled;
 * the scale is applied here, where the renderers read them. Without `size`
 * (or without a sizeRef) they are as stored. Raised detail follows scale the
 * same way, in `displacementAt`.
 */
export function resolveMaterial(o: { finish: Finish; material?: MaterialData; glow?: number }, size?: number): PhysicalParams {
  const p: PhysicalParams = { ...(FINISH_PRESETS[o.finish] ?? FINISH_PRESETS.matte) }
  const m = o.material
  if (m) {
    for (const key of Object.keys(RANGES) as (keyof MaterialData)[]) {
      const v = m[key]
      if (typeof v === 'number') (p as unknown as Record<string, number>)[key] = v
    }
    if (m.sheenColor) p.sheenColor = m.sheenColor
    if (m.attenuationColor) p.attenuationColor = m.attenuationColor
    if (m.specularColor) p.specularColor = m.specularColor
    if (m.subsurfaceColor) p.subsurfaceColor = m.subsurfaceColor
    // Sheen asked for on a finish without it needs a roughness that shows.
    if (m.sheen !== undefined && m.sheenRoughness === undefined && p.sheenRoughness >= 1) p.sheenRoughness = 0.5
    const k = glassScale(m, size)
    if (k !== 1) {
      p.thickness *= k
      if (Number.isFinite(p.attenuationDistance)) p.attenuationDistance *= k
      if (m.subsurfaceRadius !== undefined) p.subsurfaceRadius *= k
      p.edge *= k
    }
  }
  if (o.glow !== undefined) p.emissive = Math.max(0, o.glow)
  return p
}

/**
 * How big an object is, for scaling its glass: the geometric mean of its
 * sides (so any uniform scale scales it exactly), times the scale of the
 * groups it sits in.
 */
export function glassSize(size: { w: number; h: number; d: number }, groupScale = 1): number {
  const side = (v: number): number => Math.max(0.5, Math.abs(v))
  return Math.cbrt(side(size.w) * side(size.h) * side(size.d)) * Math.abs(groupScale)
}

/** Whether a material has settings that scale with the object (and so needs a sizeRef). */
export const scalesWithSize = (m: MaterialData | undefined): boolean =>
  !!m && (m.displacement !== undefined || m.thickness !== undefined || !!m.edge || m.craft?.size !== undefined || m.subsurfaceRadius !== undefined || (m.attenuationDistance !== undefined && Number.isFinite(m.attenuationDistance)))

/** How much the material's glass is scaled at `size`: size / sizeRef, or 1. */
export function glassScale(m: MaterialData | undefined, size: number | undefined): number {
  if (!m?.sizeRef || size === undefined || !(size > 0) || !scalesWithSize(m)) return 1
  return size / m.sizeRef
}

/**
 * A material's raised detail at `size` (glassSizeOf, as for glass): the amount
 * is pixels at the size the object had when it was set, so bricks on a wall
 * made twice as big stand out twice as far. `detail` stays as given: it is the
 * size of the faces on the canvas, whatever the object's size.
 */
export function displacementAt(m: MaterialData | undefined, size: number | undefined): DisplacementData | undefined {
  if (!m?.displacement) return undefined
  return { ...m.displacement, amount: m.displacement.amount * glassScale(m, size) }
}

/**
 * The same material with its thickness and attenuation restated at `size`
 * (what they show as now) and sizeRef set to `size`: done before new values
 * are given in pixels at the object's current size. A material with nothing
 * that scales loses its sizeRef.
 */
export function rebaseGlass(m: MaterialData, size: number): MaterialData {
  const out: MaterialData = { ...m }
  const k = glassScale(m, size)
  if (out.thickness !== undefined) out.thickness = round3(out.thickness * k)
  if (out.attenuationDistance !== undefined && Number.isFinite(out.attenuationDistance)) out.attenuationDistance = round3(out.attenuationDistance * k)
  if (out.subsurfaceRadius !== undefined) out.subsurfaceRadius = round3(out.subsurfaceRadius * k)
  if (out.edge !== undefined) out.edge = round3(out.edge * k)
  if (out.craft?.size !== undefined) out.craft = { ...out.craft, size: round3(out.craft.size * k) }
  if (out.displacement) out.displacement = { ...out.displacement, amount: round3(out.displacement.amount * k) }
  if (scalesWithSize(out) && size > 0) out.sizeRef = round3(size)
  else delete out.sizeRef
  return out
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000

/** A material from the library: a finish, a colour and settings on top. */
export interface LibraryMaterial {
  id: string
  label: string
  finish: Finish
  color?: string
  material?: MaterialData
  /** Built in, or saved by the user. */
  builtIn?: boolean
}

/** The house looks and common real materials. */
export const MATERIAL_LIBRARY: LibraryMaterial[] = [
  { id: 'soft-plastic', label: 'Soft plastic', finish: 'soft-plastic' },
  { id: 'glossy-plastic', label: 'Glossy plastic', finish: 'gloss' },
  { id: 'clay', label: 'Clay', finish: 'clay' },
  { id: 'rubber', label: 'Rubber', finish: 'rubber' },
  { id: 'ceramic', label: 'Ceramic', finish: 'gloss', color: '#f4f1ea', material: { roughness: 0.12, clearcoat: 0.8, clearcoatRoughness: 0.04 } },
  { id: 'car-paint', label: 'Car paint', finish: 'gloss', material: { metalness: 0.55, roughness: 0.38, clearcoat: 1, clearcoatRoughness: 0.02 } },
  { id: 'satin-metal', label: 'Satin metal', finish: 'satin-metal' },
  { id: 'gold', label: 'Gold', finish: 'polished-metal', color: '#f2c25a', material: { roughness: 0.2 } },
  { id: 'silver', label: 'Silver', finish: 'polished-metal', color: '#dcdfe4', material: { roughness: 0.18 } },
  { id: 'bronze', label: 'Bronze', finish: 'satin-metal', color: '#c27b47', material: { roughness: 0.3 } },
  { id: 'copper', label: 'Copper', finish: 'satin-metal', color: '#e0865a', material: { roughness: 0.26 } },
  { id: 'brushed-steel', label: 'Brushed steel', finish: 'satin-metal', color: '#b9bec5', material: { roughness: 0.34, anisotropy: 0.85 } },
  { id: 'chrome', label: 'Chrome', finish: 'chrome', color: '#e9ecef' },
  { id: 'clear-glass', label: 'Clear glass', finish: 'glass', color: '#ffffff', material: { roughness: 0.02 } },
  { id: 'frosted-glass', label: 'Frosted glass', finish: 'glass', color: '#f2f6fa', material: { roughness: 0.35 } },
  { id: 'tinted-glass', label: 'Tinted glass', finish: 'glass', color: '#ffffff', material: { roughness: 0.03, attenuationColor: '#3d8fd8', attenuationDistance: 160 } },
  { id: 'pearl', label: 'Pearl', finish: 'pearl', color: '#f3eee8' },
  { id: 'wax', label: 'Candle wax', finish: 'matte', color: '#f2e8d5', material: { roughness: 0.38, ior: 1.45, subsurface: 1, subsurfaceRadius: 14, subsurfaceColor: '#f3d9b5' } },
  { id: 'jade', label: 'Jade', finish: 'gloss', color: '#4f8a68', material: { roughness: 0.1, clearcoat: 0.6, clearcoatRoughness: 0.05, ior: 1.6, subsurface: 1, subsurfaceRadius: 12, subsurfaceColor: '#3f7c5a' } },
  { id: 'skin', label: 'Skin', finish: 'matte', color: '#e2b195', material: { roughness: 0.45, sheen: 0.2, sheenRoughness: 0.6, ior: 1.4, subsurface: 1, subsurfaceRadius: 5, subsurfaceColor: '#e39f84' } },
  { id: 'soap', label: 'Soap', finish: 'gloss', color: '#f4f0f7', material: { roughness: 0.22, clearcoat: 0.4, clearcoatRoughness: 0.1, subsurface: 1, subsurfaceRadius: 22, subsurfaceColor: '#e6dcf2' } },
  { id: 'milk', label: 'Milk', finish: 'gloss', color: '#f7f6f2', material: { roughness: 0.08, subsurface: 1, subsurfaceRadius: 6, subsurfaceColor: '#f3efe6' } },
  { id: 'velvet', label: 'Velvet', finish: 'velvet' },
  {
    id: 'marble', label: 'Marble', finish: 'gloss', color: '#f1efea',
    material: {
      roughness: 0.16, clearcoat: 0.5,
      textures: [{ kind: 'voronoi', channel: 'color', detail: 1, scale: 3, colors: [{ at: 0, color: '#8d8a86' }, { at: 0.18, color: '#d8d5cf' }, { at: 0.45, color: '#f1efea' }], strength: 0.8 }]
    }
  },
  {
    id: 'wood', label: 'Wood', finish: 'matte', color: '#a8703f',
    material: {
      roughness: 0.6,
      textures: [
        { kind: 'wave', channel: 'color', scale: 9, detail: 1.6, angle: 90, colors: [{ at: 0, color: '#6e4322' }, { at: 1, color: '#b98049' }] },
        { kind: 'wave', channel: 'bump', scale: 9, detail: 1.6, angle: 90, strength: 0.15 }
      ]
    }
  },
  {
    id: 'concrete', label: 'Concrete', finish: 'matte', color: '#9a9893',
    material: {
      textures: [
        { kind: 'noise', channel: 'color', scale: 6, detail: 6, colors: [{ at: 0, color: '#7c7a75' }, { at: 1, color: '#b2b0aa' }], strength: 0.9 },
        { kind: 'noise', channel: 'bump', scale: 24, detail: 3, strength: 0.25, seed: 4 }
      ]
    }
  },
  {
    id: 'worn-metal', label: 'Worn metal', finish: 'satin-metal', color: '#9ea4ab',
    material: {
      textures: [
        { kind: 'scratches', channel: 'roughness', scale: 8, low: 0.32, high: 0.1 },
        { kind: 'scratches', channel: 'bump', scale: 8, strength: 0.2 },
        { kind: 'noise', channel: 'roughness', scale: 4, detail: 5, low: 0.2, high: 0.5, strength: 0.5, seed: 3 }
      ]
    }
  },
  {
    id: 'rust', label: 'Rust', finish: 'dull-metal', color: '#8c8f93',
    material: {
      textures: [
        { kind: 'noise', channel: 'metalness', scale: 3, detail: 6, low: 1, high: 0, seed: 9 },
        { kind: 'noise', channel: 'color', scale: 3, detail: 6, seed: 9, colors: [{ at: 0, color: '#8c8f93' }, { at: 0.5, color: '#8c8f93' }, { at: 0.62, color: '#8a4a22' }, { at: 1, color: '#5e2e14' }] },
        { kind: 'noise', channel: 'roughness', scale: 3, detail: 6, seed: 9, low: 0.4, high: 0.95 }
      ]
    }
  },
  // Node graphs (three/nodes.ts): looks a texture stack can't make.
  {
    id: 'veined-marble', label: 'Veined marble', finish: 'gloss', color: '#efece6',
    material: {
      roughness: 0.14, clearcoat: 0.6, clearcoatRoughness: 0.05,
      nodes: {
        nodes: [
          { id: 'veins', type: 'wave', x: 20, y: 20, params: { scale: 2, angle: 35, distortion: 2.5, seed: 7 } },
          { id: 'push', type: 'noise', x: 20, y: 230, params: { scale: 3, detail: 6, seed: 2 } },
          { id: 'warp', type: 'warp', x: 230, y: 110, params: { amount: 0.12 } },
          // Veins sit where the warped bands cross the middle: distance from 0.5, narrowed to a line.
          { id: 'edge', type: 'math', x: 440, y: 20, params: { op: 'difference', b: 0.5 } },
          { id: 'thin', type: 'map_range', x: 440, y: 275, params: { from_min: 0, from_max: 0.11, to_min: 1, to_max: 0 } },
          { id: 'ramp', type: 'ramp', x: 650, y: 20, params: { stops: [{ at: 0, color: '#efece6' }, { at: 0.5, color: '#d9d4cb' }, { at: 1, color: '#6f6a63' }] } },
          { id: 'output', type: 'output', x: 860, y: 40 }
        ],
        links: [
          { from: 'veins', to: 'warp', input: 'value' },
          { from: 'push', to: 'warp', input: 'by' },
          { from: 'warp', to: 'edge', input: 'a' },
          { from: 'edge', to: 'thin', input: 'value' },
          { from: 'thin', to: 'ramp', input: 'fac' },
          { from: 'ramp', to: 'output', input: 'color' }
        ]
      }
    }
  },
  {
    id: 'terrazzo', label: 'Terrazzo', finish: 'matte', color: '#e7e2da',
    material: {
      roughness: 0.32,
      nodes: {
        nodes: [
          { id: 'cells', type: 'voronoi', x: 20, y: 20, params: { scale: 9, mode: 'cells', seed: 5 } },
          { id: 'rough', type: 'noise', x: 20, y: 210, params: { scale: 14, detail: 3, seed: 11 } },
          { id: 'warp', type: 'warp', x: 230, y: 20, params: { amount: 0.025 } },
          // Chips: the middle of each warped cell, cut sharp.
          { id: 'cut', type: 'math', x: 440, y: 20, params: { op: 'step', a: 0.36 } },
          { id: 'tone', type: 'noise', x: 230, y: 250, params: { scale: 6, detail: 2, seed: 3 } },
          { id: 'ramp', type: 'ramp', x: 440, y: 270, params: { stops: [{ at: 0, color: '#3d4448' }, { at: 0.38, color: '#3d4448' }, { at: 0.4, color: '#b06a50' }, { at: 0.55, color: '#b06a50' }, { at: 0.57, color: '#cfc6b8' }, { at: 0.7, color: '#cfc6b8' }, { at: 0.72, color: '#7d8a86' }, { at: 1, color: '#7d8a86' }] } },
          { id: 'mix', type: 'mix', x: 650, y: 60, params: { mode: 'mix', a: '#e7e2da' } },
          { id: 'output', type: 'output', x: 860, y: 40 }
        ],
        links: [
          { from: 'cells', to: 'warp', input: 'value' },
          { from: 'rough', to: 'warp', input: 'by' },
          { from: 'warp', to: 'cut', input: 'b' },
          { from: 'tone', to: 'ramp', input: 'fac' },
          { from: 'cut', to: 'mix', input: 'fac' },
          { from: 'ramp', to: 'mix', input: 'b' },
          { from: 'mix', to: 'output', input: 'color' }
        ]
      }
    }
  },
  {
    id: 'worn-paint', label: 'Worn paint', finish: 'matte', color: '#b23a2e',
    material: {
      nodes: {
        nodes: [
          { id: 'edges', type: 'edges', x: 20, y: 20, params: { amount: 1.2 } },
          { id: 'break', type: 'surface_noise', x: 20, y: 160, params: { scale: 16, seed: 4 } },
          // Wear: edges, broken up by noise, cut to a clean line where the paint stops.
          { id: 'wear', type: 'math', x: 230, y: 20, params: { op: 'multiply' } },
          { id: 'cut', type: 'map_range', x: 440, y: 20, params: { from_min: 0.36, from_max: 0.41 } },
          { id: 'paint', type: 'mix', x: 650, y: 20, params: { mode: 'mix', a: '#b23a2e', b: '#a3a8ae' } },
          { id: 'rough', type: 'map_range', x: 650, y: 260, params: { to_min: 0.6, to_max: 0.3 } },
          { id: 'output', type: 'output', x: 860, y: 40 }
        ],
        links: [
          { from: 'edges', to: 'wear', input: 'a' },
          { from: 'break', to: 'wear', input: 'b' },
          { from: 'wear', to: 'cut', input: 'value' },
          { from: 'cut', to: 'paint', input: 'fac' },
          { from: 'paint', to: 'output', input: 'color' },
          { from: 'cut', to: 'rough', input: 'value' },
          { from: 'rough', to: 'output', input: 'roughness' },
          { from: 'cut', to: 'output', input: 'metalness' }
        ]
      }
    }
  },
  {
    id: 'leather', label: 'Leather', finish: 'matte', color: '#5a3a26',
    material: {
      nodes: {
        nodes: [
          { id: 'grain', type: 'voronoi', x: 40, y: 40, params: { scale: 40, mode: 'cracks', seed: 3 } },
          { id: 'soft', type: 'blur', x: 270, y: 40, params: { radius: 2 } },
          { id: 'tone', type: 'noise', x: 40, y: 260, params: { scale: 3, detail: 4, seed: 8 } },
          { id: 'ramp', type: 'ramp', x: 270, y: 260, params: { stops: [{ at: 0, color: '#3f2718' }, { at: 1, color: '#6b4630' }] } },
          { id: 'rough', type: 'map_range', x: 500, y: 40, params: { to_min: 0.62, to_max: 0.42 } },
          { id: 'output', type: 'output', x: 730, y: 60, params: { strength: 0.45 } }
        ],
        links: [
          { from: 'grain', to: 'soft', input: 'value' },
          { from: 'tone', to: 'ramp', input: 'fac' },
          { from: 'ramp', to: 'output', input: 'color' },
          { from: 'soft', to: 'rough', input: 'value' },
          { from: 'rough', to: 'output', input: 'roughness' },
          { from: 'soft', to: 'output', input: 'bump' }
        ]
      }
    }
  }
]

/** Strength a texture layer shows with when it doesn't say. */
export function textureStrength(t: TextureLayer): number {
  return t.strength ?? (t.channel === 'bump' ? 0.5 : 1)
}

/** Values a roughness or metalness texture runs between when it doesn't say. */
export function textureRange(t: TextureLayer, current: number): [number, number] {
  const lo = t.low ?? (t.channel === 'metalness' ? 0 : Math.max(0, current - 0.25))
  const hi = t.high ?? (t.channel === 'metalness' ? 1 : Math.min(1, current + 0.25))
  return [lo, hi]
}
