// A material from words: "dark brushed steel", "worn red paint", "frosted
// blue glass", "very glossy green marble". The head noun picks a library
// material, colour words recolour it, and adjectives push its settings
// (glossy, matte, rough, brushed, worn, pearlescent, translucent…). "very" and
// "slightly" scale the next word, "not" turns it round. Words it doesn't know
// are returned, so the caller can say what was ignored. No network, no model:
// the same words always give the same material.

import { FINISH_PRESETS, MATERIAL_LIBRARY, type LibraryMaterial } from './materials'
import type { NodeGraph } from './nodes'
import type { Finish, MaterialData, TextureLayer } from './types'

export interface DescribedMaterial {
  finish: Finish
  color: string
  material?: MaterialData
  /** The library material it started from. */
  base?: string
  /** The words (and phrases) it used, and the ones it didn't know. */
  understood: string[]
  ignored: string[]
}

// ---------------------------------------------------------------- colours

interface Hsl { h: number; s: number; l: number }

function hexRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
const hex2 = (v: number): string => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')
const rgbHex = (r: number, g: number, b: number): string => `#${hex2(r)}${hex2(g)}${hex2(b)}`

export function toHsl(hex: string): Hsl {
  const [r, g, b] = hexRgb(hex).map((v) => v / 255)
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return { h: h / 6, s, l }
}

export function fromHsl({ h, s, l }: Hsl): string {
  const c = (n: number): number => {
    const k = (n + h * 12) % 12
    const a = s * Math.min(l, 1 - l)
    return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))
  }
  return rgbHex(c(0), c(8), c(4))
}

/** Material colours, not screen colours: a little softer than the CSS ones. */
const COLOUR_WORDS: Record<string, string> = {
  white: '#f2f1ee', 'off white': '#ece8df', ivory: '#f1ead8', cream: '#efe3c8', beige: '#d9c7a7', sand: '#d4bf94', tan: '#c19a6b',
  black: '#1c1c1e', charcoal: '#36383b', grey: '#8a8d91', gray: '#8a8d91', silver: '#c9ccd1', 'slate': '#5d6670',
  red: '#c0322b', crimson: '#a51d2d', scarlet: '#d0342c', maroon: '#6e1f24', burgundy: '#6b1f2f', wine: '#6a2135', cherry: '#a8202f',
  orange: '#e0712a', amber: '#e39a2b', copper: '#c0724a', rust: '#9a4a24', terracotta: '#c2643f', coral: '#e8735f', peach: '#efb08e', salmon: '#e8907a',
  yellow: '#e8c435', gold: '#d9aa3f', golden: '#d9aa3f', mustard: '#c99b2d', lemon: '#eed85a',
  green: '#3f8f4e', lime: '#8cc63f', olive: '#6b6b2f', 'forest green': '#2f5d3a', emerald: '#1f8a5c', mint: '#9ad7b5', sage: '#9aae8f', jade: '#4f8a68', teal: '#2a8580',
  blue: '#2f64c0', navy: '#1f2f5c', 'navy blue': '#1f2f5c', 'sky blue': '#7fb3e0', 'baby blue': '#a9cbe8', cobalt: '#2350a8', azure: '#3a86d0', cyan: '#3fb5c8', turquoise: '#3ab8ac', indigo: '#3b3b8f', 'royal blue': '#2d4fb5',
  purple: '#6f3fa0', violet: '#7d4fc0', lavender: '#b7a3d8', lilac: '#c3a7d6', plum: '#6a2e5c', magenta: '#c0368a', pink: '#e7889f', rose: '#d9637a', 'hot pink': '#e0408a', fuchsia: '#c43a9b',
  brown: '#7a4e2d', chocolate: '#4e2f1f', coffee: '#5a3d2b', caramel: '#b77a3c', walnut: '#5d4030', bronze: '#a66d3f', khaki: '#b4a679'
}

const SHADES: Record<string, (c: Hsl, k: number) => Hsl> = {
  dark: (c, k) => ({ ...c, l: c.l * (1 - 0.45 * k) }),
  deep: (c, k) => ({ ...c, l: c.l * (1 - 0.35 * k), s: Math.min(1, c.s * (1 + 0.25 * k)) }),
  light: (c, k) => ({ ...c, l: c.l + (1 - c.l) * 0.45 * k }),
  pale: (c, k) => ({ ...c, l: c.l + (1 - c.l) * 0.55 * k, s: c.s * (1 - 0.4 * k) }),
  bright: (c, k) => ({ ...c, s: Math.min(1, c.s * (1 + 0.35 * k)), l: Math.min(0.62, c.l + 0.06 * k) }),
  vivid: (c, k) => ({ ...c, s: Math.min(1, c.s * (1 + 0.45 * k)) }),
  muted: (c, k) => ({ ...c, s: c.s * (1 - 0.5 * k) }),
  dusty: (c, k) => ({ ...c, s: c.s * (1 - 0.45 * k), l: c.l + (0.6 - c.l) * 0.2 * k }),
  pastel: (c, k) => ({ ...c, s: c.s * (1 - 0.35 * k), l: c.l + (1 - c.l) * 0.6 * k })
}
const SHADE_ALIASES: Record<string, string> = { darker: 'dark', lighter: 'light', faded: 'dusty', washed: 'dusty', rich: 'deep' }

const shade = (hex: string, name: string, k: number): string => fromHsl(SHADES[name](toHsl(hex), k))

const mixHex = (a: string, b: string): string => {
  const x = hexRgb(a), y = hexRgb(b)
  return rgbHex((x[0] + y[0]) / 2, (x[1] + y[1]) / 2, (x[2] + y[2]) / 2)
}

/** Stone, wood and hide take colour words as their own, quieter colours: green marble is not paint green. */
const NATURAL = new Set(['marble', 'veined-marble', 'terrazzo', 'wood', 'concrete', 'leather', 'jade'])
const natural = (hex: string): string => {
  const c = toHsl(hex)
  return fromHsl({ ...c, s: c.s * 0.55, l: c.l > 0.35 ? 0.35 + (c.l - 0.35) * 0.7 : c.l })
}

/** `stop` recoloured to the hue and colour of `to`, keeping how light it is next to `base`. */
function tint(stop: string, to: string, base: string): string {
  const s = toHsl(stop), t = toHsl(to), b = toHsl(base)
  // The stop's lightness relative to the material's own colour, carried onto the new one.
  const rel = b.l > 0.001 ? s.l / b.l : 1
  return fromHsl({ h: t.h, s: t.s * (0.55 + 0.45 * Math.min(1, s.s / Math.max(0.05, b.s, s.s))), l: Math.max(0, Math.min(0.97, t.l * rel)) })
}

// ---------------------------------------------------------------- nouns

interface Noun {
  /** A library material id, or a look of its own. */
  preset?: string
  finish?: Finish
  color?: string
  material?: MaterialData
}

/** Words for materials. Longer phrases are tried first, so "brushed steel" beats "steel". */
const NOUNS: Record<string, Noun> = {
  gold: { preset: 'gold' }, 'rose gold': { preset: 'gold', color: '#e3a48a' }, 'white gold': { preset: 'gold', color: '#e6e1d3' },
  silver: { preset: 'silver' }, bronze: { preset: 'bronze' }, copper: { preset: 'copper' },
  brass: { finish: 'polished-metal', color: '#d8b25c', material: { roughness: 0.22 } },
  chrome: { preset: 'chrome' }, 'brushed steel': { preset: 'brushed-steel' }, 'brushed metal': { preset: 'brushed-steel' },
  'stainless steel': { preset: 'brushed-steel', material: { roughness: 0.24, anisotropy: 0.5 } },
  steel: { finish: 'satin-metal', color: '#b4b9bf', material: { roughness: 0.3 } },
  aluminium: { finish: 'satin-metal', color: '#c8ccd0', material: { roughness: 0.34 } }, aluminum: { finish: 'satin-metal', color: '#c8ccd0', material: { roughness: 0.34 } },
  titanium: { finish: 'satin-metal', color: '#9a9b98', material: { roughness: 0.32 } },
  iron: { finish: 'dull-metal', color: '#6f7277', material: { roughness: 0.55 } }, 'cast iron': { finish: 'dull-metal', color: '#3c3d3f', material: { roughness: 0.7 } },
  metal: { preset: 'satin-metal' }, 'worn metal': { preset: 'worn-metal' }, rust: { preset: 'rust' },
  glass: { preset: 'clear-glass' }, 'frosted glass': { preset: 'frosted-glass' }, 'tinted glass': { preset: 'tinted-glass' }, crystal: { preset: 'clear-glass', material: { ior: 1.9 } },
  ice: { finish: 'glass', color: '#f4f9fc', material: { roughness: 0.12, ior: 1.31, attenuationColor: '#bfe3f2', attenuationDistance: 220 } },
  diamond: { finish: 'glass', color: '#ffffff', material: { roughness: 0, ior: 2.33 } },
  water: { finish: 'glass', color: '#ffffff', material: { roughness: 0, ior: 1.33, attenuationColor: '#cfe9ee', attenuationDistance: 400 } },
  ceramic: { preset: 'ceramic' }, porcelain: { preset: 'ceramic' }, enamel: { finish: 'gloss', material: { roughness: 0.1, clearcoat: 1, clearcoatRoughness: 0.03 } },
  'car paint': { preset: 'car-paint' }, paint: { finish: 'gloss', material: { roughness: 0.32, clearcoat: 0.5 } }, 'worn paint': { preset: 'worn-paint' },
  lacquer: { finish: 'gloss', material: { roughness: 0.08, clearcoat: 1, clearcoatRoughness: 0.02 } },
  plastic: { preset: 'soft-plastic' }, 'glossy plastic': { preset: 'glossy-plastic' }, 'soft plastic': { preset: 'soft-plastic' }, vinyl: { preset: 'glossy-plastic' },
  clay: { preset: 'clay' }, plasticine: { preset: 'clay' }, rubber: { preset: 'rubber' }, silicone: { preset: 'rubber', material: { roughness: 0.45, subsurface: 0.6, subsurfaceRadius: 8 } },
  pearl: { preset: 'pearl' }, velvet: { preset: 'velvet' }, fabric: { preset: 'velvet', material: { sheen: 0.6 } }, cloth: { preset: 'velvet', material: { sheen: 0.6 } }, felt: { preset: 'velvet', material: { sheen: 0.45, sheenRoughness: 0.8 } },
  wax: { preset: 'wax' }, candle: { preset: 'wax' }, jade: { preset: 'jade' }, skin: { preset: 'skin' }, soap: { preset: 'soap' }, milk: { preset: 'milk' },
  marble: { preset: 'veined-marble' }, 'cloudy marble': { preset: 'marble' }, terrazzo: { preset: 'terrazzo' },
  wood: { preset: 'wood' }, wooden: { preset: 'wood' }, oak: { preset: 'wood', color: '#b88a55' }, walnut: { preset: 'wood', color: '#6b4630' }, pine: { preset: 'wood', color: '#d2a86e' }, mahogany: { preset: 'wood', color: '#7c3a26' },
  concrete: { preset: 'concrete' }, cement: { preset: 'concrete' }, stone: { preset: 'concrete', material: { roughness: 0.8 } },
  leather: { preset: 'leather' }, plaster: { finish: 'matte', color: '#ebe6dc', material: { roughness: 0.92 } }, chalk: { finish: 'matte', color: '#f1efe9', material: { roughness: 1 } },
  paper: { finish: 'matte', color: '#f3f0e8', material: { roughness: 0.9, sheen: 0.2 } }, cardboard: { finish: 'matte', color: '#b8905e', material: { roughness: 0.95 } },
  obsidian: { finish: 'gloss', color: '#141416', material: { roughness: 0.05 } }, onyx: { finish: 'gloss', color: '#1d1d20', material: { roughness: 0.08 } },
  chocolate: { finish: 'gloss', color: '#4e2f1f', material: { roughness: 0.3, clearcoat: 0.3, subsurface: 0.4, subsurfaceRadius: 3 } },
  neon: { finish: 'glow' }
}
const NOUN_PHRASES = Object.keys(NOUNS).sort((a, b) => b.split(' ').length - a.split(' ').length || b.length - a.length)
const COLOUR_PHRASES = Object.keys(COLOUR_WORDS).sort((a, b) => b.split(' ').length - a.split(' ').length || b.length - a.length)

// ---------------------------------------------------------------- adjectives

/** What a describing word does, at strength k (1 normal, 1.6 "very", 0.5 "slightly"). */
type Change = (m: Look, k: number) => void

interface Look {
  finish: Finish
  color: string
  material: MaterialData
}

const num = (m: Look, key: keyof MaterialData): number => {
  const own = m.material[key]
  if (typeof own === 'number') return own
  const p = FINISH_PRESETS[m.finish] as unknown as Record<string, number | undefined>
  return p[key as string] ?? 0
}
const set = (m: Look, key: keyof MaterialData, v: number): void => {
  ;(m.material as Record<string, unknown>)[key] = Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000
}
const lerp = (a: number, b: number, t: number): number => a + (b - a) * Math.max(0, Math.min(1, t))
const isGlass = (m: Look): boolean => m.finish === 'glass' || num(m, 'transmission') > 0.5
const isMetal = (m: Look): boolean => num(m, 'metalness') > 0.5

const addTexture = (m: Look, t: TextureLayer): void => {
  if (m.material.nodes) return
  m.material.textures = [...(m.material.textures ?? []), t].slice(-8)
}

const ADJECTIVES: Record<string, { change: Change; opposite?: string }> = {
  glossy: { change: (m, k) => { set(m, 'roughness', num(m, 'roughness') * Math.pow(0.35, k)); if (!isMetal(m)) set(m, 'clearcoat', Math.max(num(m, 'clearcoat'), 0.6 * Math.min(1, k))) }, opposite: 'matte' },
  matte: { change: (m, k) => { set(m, 'roughness', lerp(num(m, 'roughness'), 0.88, 0.8 * k)); set(m, 'clearcoat', num(m, 'clearcoat') * (1 - Math.min(1, k))) }, opposite: 'glossy' },
  satin: { change: (m, k) => set(m, 'roughness', lerp(num(m, 'roughness'), 0.38, k)) },
  polished: { change: (m, k) => set(m, 'roughness', num(m, 'roughness') * Math.pow(0.3, k)), opposite: 'rough' },
  rough: { change: (m, k) => set(m, 'roughness', num(m, 'roughness') + (1 - num(m, 'roughness')) * 0.45 * k), opposite: 'smooth' },
  smooth: { change: (m, k) => set(m, 'roughness', num(m, 'roughness') * Math.pow(0.65, k)), opposite: 'rough' },
  wet: { change: (m, k) => { set(m, 'roughness', num(m, 'roughness') * Math.pow(0.4, k)); set(m, 'clearcoat', Math.min(1, k)); set(m, 'clearcoatRoughness', 0.02) } },
  lacquered: { change: (m, k) => { set(m, 'clearcoat', Math.min(1, k)); set(m, 'clearcoatRoughness', 0.03) } },
  brushed: { change: (m, k) => { set(m, 'anisotropy', 0.85 * Math.min(1, k)); set(m, 'roughness', lerp(num(m, 'roughness'), 0.32, 0.7)) } },
  metallic: { change: (m, k) => { set(m, 'metalness', Math.min(1, 0.6 + 0.4 * k)); set(m, 'transmission', 0) }, opposite: 'nonmetallic' },
  nonmetallic: { change: (m) => set(m, 'metalness', 0) },
  pearlescent: { change: (m, k) => set(m, 'iridescence', 0.75 * Math.min(1.3, k)) },
  iridescent: { change: (m, k) => set(m, 'iridescence', Math.min(1, k)) },
  sheen: { change: (m, k) => set(m, 'sheen', 0.7 * Math.min(1.4, k)) },
  fuzzy: { change: (m, k) => { set(m, 'sheen', 0.9 * Math.min(1.1, k)); set(m, 'roughness', lerp(num(m, 'roughness'), 1, 0.7)) } },
  translucent: { change: (m, k) => { set(m, 'subsurface', Math.min(1, k)); if (!m.material.subsurfaceRadius) m.material.subsurfaceRadius = 10 } },
  clear: {
    change: (m, k) => {
      m.finish = 'glass'
      set(m, 'transmission', Math.min(1, k)); set(m, 'metalness', 0)
      set(m, 'roughness', Math.min(num(m, 'roughness'), 0.05))
    },
    opposite: 'opaque'
  },
  opaque: { change: (m) => { set(m, 'transmission', 0); if (m.finish === 'glass') m.finish = 'gloss' } },
  frosted: { change: (m, k) => set(m, 'roughness', lerp(num(m, 'roughness'), 0.36, Math.min(1, k))) },
  glowing: { change: (m) => { m.finish = 'glow' } },
  worn: {
    change: (m, k) => {
      addTexture(m, { kind: 'scratches', channel: 'roughness', scale: 8, low: Math.max(0.05, num(m, 'roughness') + 0.12), high: Math.max(0.03, num(m, 'roughness') - 0.12), strength: Math.min(1, 0.7 * k) })
      addTexture(m, { kind: 'scratches', channel: 'bump', scale: 8, strength: 0.2 * Math.min(1.5, k) })
    },
    opposite: 'new'
  },
  new: { change: (m) => { if (m.material.textures) m.material.textures = m.material.textures.filter((t) => t.kind !== 'scratches') } },
  bumpy: { change: (m, k) => addTexture(m, { kind: 'noise', channel: 'bump', scale: 10, detail: 4, strength: 0.35 * Math.min(1.6, k) }) },
  hammered: { change: (m, k) => addTexture(m, { kind: 'voronoi', channel: 'bump', scale: 12, detail: 0, strength: 0.4 * Math.min(1.5, k) }) },
  grainy: { change: (m, k) => addTexture(m, { kind: 'noise', channel: 'bump', scale: 48, detail: 2, strength: 0.18 * Math.min(1.6, k), seed: 5 }) },
  cracked: { change: (m, k) => addTexture(m, { kind: 'voronoi', channel: 'bump', scale: 6, detail: 1, strength: 0.4 * Math.min(1.5, k), seed: 2 }) },
  mottled: { change: (m, k) => addTexture(m, { kind: 'noise', channel: 'color', scale: 5, detail: 5, strength: 0.45 * Math.min(1.6, k), colors: [{ at: 0, color: shade(m.color, 'dark', 0.4) }, { at: 1, color: shade(m.color, 'light', 0.25) }] }) }
}
const ADJ_ALIASES: Record<string, string> = {
  gloss: 'glossy', 'clear coat': 'lacquered', clearcoat: 'lacquered', 'clear coated': 'lacquered', shiny: 'glossy', glassy: 'glossy', varnished: 'lacquered', lacquer: 'lacquered', shiney: 'glossy', reflective: 'polished', mirror: 'polished', mirrored: 'polished',
  flat: 'matte', matt: 'matte', dull: 'matte', chalky: 'matte', powdery: 'matte', eggshell: 'satin', 'semi gloss': 'satin', semigloss: 'satin', silky: 'satin',
  coarse: 'rough', rugged: 'rough', sleek: 'smooth', metal: 'metallic', iridescence: 'iridescent', holographic: 'iridescent', rainbow: 'iridescent', 'oil slick': 'iridescent', pearly: 'pearlescent',
  furry: 'fuzzy', plush: 'fuzzy', velvety: 'fuzzy', waxy: 'translucent', 'see through': 'clear', transparent: 'clear', 'non metallic': 'nonmetallic',
  frosty: 'frosted', foggy: 'frosted', misty: 'frosted', glow: 'glowing', emissive: 'glowing', luminous: 'glowing', lit: 'glowing',
  scratched: 'worn', scuffed: 'worn', used: 'worn', old: 'worn', weathered: 'worn', aged: 'worn', distressed: 'worn', brand: 'new', pristine: 'new', clean: 'new',
  textured: 'bumpy', pitted: 'bumpy', dimpled: 'hammered', sandy: 'grainy', speckled: 'grainy', crackled: 'cracked', blotchy: 'mottled', patchy: 'mottled'
}
const ADJ_PHRASES = [...Object.keys(ADJECTIVES), ...Object.keys(ADJ_ALIASES)].sort((a, b) => b.split(' ').length - a.split(' ').length)

const STRONGER = new Set(['very', 'extra', 'super', 'highly', 'really', 'ultra', 'extremely', 'heavily', 'deeply', 'fully'])
const WEAKER = new Set(['slightly', 'somewhat', 'lightly', 'barely', 'faintly', 'mildly', 'little', 'bit', 'semi', 'kind', 'kinda', 'sort'])
const NEGATE = new Set(['not', 'non', 'no', 'un'])
const FILLER = new Set(['a', 'an', 'the', 'of', 'with', 'and', 'in', 'made', 'like', 'look', 'looking', 'finish', 'material', 'surface', 'texture', 'colour', 'color', 'coloured', 'colored', 'tone', 'toned', 'ish', 'that', 'is', 'it', 'some', 'kind', 'of', 'type'])

// ---------------------------------------------------------------- parsing

/** Words, with British/American spellings and hyphens made the same. */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/colour/g, 'color')
    .replace(/grey/g, 'gray')
    .replace(/[-_/]/g, ' ')
    .replace(/[^a-z0-9# ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}
const spell = (p: string): string => p.replace(/colour/g, 'color').replace(/grey/g, 'gray')

/** The phrase from `list` that starts at word i, longest first. */
function phraseAt(ws: string[], i: number, list: string[]): string | null {
  for (const p of list) {
    const parts = spell(p).split(' ')
    if (parts.every((w, k) => ws[i + k] === w)) return p
  }
  return null
}

type Token =
  | { kind: 'noun'; text: string; noun: Noun }
  | { kind: 'colour'; text: string; hex: string }
  | { kind: 'shade'; text: string; shade: string }
  | { kind: 'adj'; text: string; adj: string }
  | { kind: 'more' | 'less' | 'not'; text: string }
  | { kind: 'unknown'; text: string }

function tokens(text: string, library: LibraryMaterial[]): Token[] {
  const ws = words(text)
  // Saved materials by name, as nouns, before the built-in words.
  const saved: Record<string, Noun> = {}
  for (const m of library) if (!MATERIAL_LIBRARY.some((b) => b.id === m.id)) saved[m.label.toLowerCase().replace(/[-_/]/g, ' ').replace(/[^a-z0-9 ]+/g, ' ').trim()] = { preset: m.id }
  const savedPhrases = Object.keys(saved).filter(Boolean).sort((a, b) => b.split(' ').length - a.split(' ').length)
  const out: Token[] = []
  for (let i = 0; i < ws.length; ) {
    const w = ws[i]
    if (/^#[0-9a-f]{6}$/.test(w) || /^#[0-9a-f]{3}$/.test(w)) {
      const hex = w.length === 4 ? `#${w[1]}${w[1]}${w[2]}${w[2]}${w[3]}${w[3]}` : w
      out.push({ kind: 'colour', text: w, hex })
      i++
      continue
    }
    const mine = phraseAt(ws, i, savedPhrases)
    if (mine) {
      out.push({ kind: 'noun', text: mine, noun: saved[mine] })
      i += mine.split(' ').length
      continue
    }
    // A noun phrase and a colour phrase can share a word ("gold", "jade", "rust"): the longer wins,
    // and on a tie it is a noun here; describeMaterial makes it a colour when it isn't the head noun.
    const noun = phraseAt(ws, i, NOUN_PHRASES)
    const colour = phraseAt(ws, i, COLOUR_PHRASES)
    const adj = phraseAt(ws, i, ADJ_PHRASES)
    const len = (p: string | null): number => (p ? spell(p).split(' ').length : 0)
    if (noun && len(noun) >= len(colour) && len(noun) >= len(adj)) {
      out.push({ kind: 'noun', text: noun, noun: NOUNS[noun] })
      i += len(noun)
      continue
    }
    if (colour && len(colour) >= len(adj)) {
      out.push({ kind: 'colour', text: colour, hex: COLOUR_WORDS[colour] })
      i += len(colour)
      continue
    }
    if (adj) {
      out.push({ kind: 'adj', text: adj, adj: ADJ_ALIASES[adj] ?? adj })
      i += len(adj)
      continue
    }
    const sh = SHADES[w] ? w : SHADE_ALIASES[w]
    if (sh) out.push({ kind: 'shade', text: w, shade: sh })
    else if (STRONGER.has(w)) out.push({ kind: 'more', text: w })
    else if (WEAKER.has(w)) out.push({ kind: 'less', text: w })
    else if (NEGATE.has(w)) out.push({ kind: 'not', text: w })
    else if (/^(ish|y)$/.test(w) || FILLER.has(w)) {
      // Small words carry nothing.
    } else out.push({ kind: 'unknown', text: w })
    i++
  }
  return out
}

/** Every colour in a texture stack or a node graph, recoloured by `fn`. */
function recolour(m: MaterialData, fn: (c: string) => string): void {
  if (m.textures) {
    m.textures = m.textures.map((t) => (t.colors ? { ...t, colors: t.colors.map((s) => ({ ...s, color: fn(s.color) })) } : t))
  }
  if (m.nodes) {
    const g = m.nodes as NodeGraph
    const fix = (n: { params?: Record<string, unknown> }): void => {
      const p = n.params
      if (!p) return
      for (const [k, v] of Object.entries(p)) {
        if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) p[k] = fn(v)
        else if (Array.isArray(v) && v.every((s) => s && typeof s === 'object' && typeof (s as { color?: unknown }).color === 'string')) {
          p[k] = (v as { at: number; color: string }[]).map((s) => ({ ...s, color: fn(s.color) }))
        }
      }
    }
    g.nodes.forEach(fix)
    g.groups?.forEach((d) => d.nodes.forEach(fix))
  }
}

/** Whether a stack or graph uses exactly this colour somewhere. */
function usesColour(m: MaterialData, hex: string): boolean {
  let found = false
  recolour(structuredClone(m), (c) => {
    if (c.toLowerCase() === hex.toLowerCase()) found = true
    return c
  })
  return found
}

/**
 * The material some words describe. `library` is every material by id (built
 * in and saved), so a saved material's name works as a noun too.
 */
export function describeMaterial(text: string, library: LibraryMaterial[] = MATERIAL_LIBRARY): DescribedMaterial {
  const list = tokens(text, library)
  // "very glossy plastic": a material named with a describing word ("glossy plastic") is split again when
  // "very", "slightly" or "not" is about that word.
  for (let i = list.length - 2; i >= 0; i--) {
    const t = list[i], n = list[i + 1]
    if ((t.kind !== 'more' && t.kind !== 'less' && t.kind !== 'not') || n.kind !== 'noun') continue
    const [first, ...rest] = n.text.split(' ')
    const adj = ADJ_ALIASES[first] ?? (ADJECTIVES[first] ? first : undefined)
    const noun = NOUNS[rest.join(' ')]
    if (adj && noun) list.splice(i + 1, 1, { kind: 'adj', text: first, adj }, { kind: 'noun', text: rest.join(' '), noun })
  }
  const understood: string[] = []
  const ignored: string[] = []

  // The head noun is the last one: "gold plastic" is plastic in gold, "rust red paint" paint in rust red.
  // Nouns before it that are also colours or describing words are those.
  let nouns = list.filter((t): t is Extract<Token, { kind: 'noun' }> => t.kind === 'noun')
  let head = nouns[nouns.length - 1]
  for (const t of nouns) {
    if (t === head) continue
    const i = list.indexOf(t)
    if (COLOUR_WORDS[t.text]) list[i] = { kind: 'colour', text: t.text, hex: COLOUR_WORDS[t.text] }
    else if (ADJ_ALIASES[t.text] || ADJECTIVES[t.text]) list[i] = { kind: 'adj', text: t.text, adj: ADJ_ALIASES[t.text] ?? t.text }
  }
  // A describing word that names a material with the head ("worn" … "paint" is worn paint) picks that material.
  if (head) {
    for (let i = 0; i < list.length; i++) {
      const t = list[i]
      const scaled = i > 0 && (list[i - 1].kind === 'more' || list[i - 1].kind === 'less' || list[i - 1].kind === 'not')
      const both = t.kind === 'adj' && !scaled ? NOUNS[`${t.text} ${head.text}`] : undefined
      if (!both) continue
      const merged: Token = { kind: 'noun', text: `${t.text} ${head.text}`, noun: both }
      list[list.indexOf(head)] = merged
      list.splice(i, 1)
      head = merged as Extract<Token, { kind: 'noun' }>
      break
    }
  }
  nouns = list.filter((t): t is Extract<Token, { kind: 'noun' }> => t.kind === 'noun')
  const look: Look = { finish: 'soft-plastic', color: '#c8c4bc', material: {} }
  let base: string | undefined
  let baseColour = look.color
  if (head) {
    const n = head.noun
    const lib = n.preset ? library.find((m) => m.id === n.preset) : undefined
    if (lib) {
      base = lib.id
      look.finish = lib.finish
      if (lib.color) look.color = lib.color
      if (lib.material) look.material = structuredClone(lib.material)
    }
    if (n.finish) look.finish = n.finish
    baseColour = look.color
    if (n.color) look.color = n.color
    if (n.material) look.material = { ...look.material, ...structuredClone(n.material) }
    // A noun's own colour recolours its pattern too ("walnut" is darker wood).
    if (n.color && lib?.color) {
      const from = lib.color
      recolour(look.material, (c) => tint(c, n.color!, from))
      baseColour = n.color
    }
  } else if (list.some((t) => t.kind === 'adj' && t.adj === 'metallic')) {
    look.finish = 'satin-metal'
  }
  // Other nouns are named but not used.
  for (const t of nouns) (t === head ? understood : ignored).push(t.text)

  // Colours: the last one named, shaded by the shade words before it.
  let colour: string | undefined
  let k = 1
  let negate = false
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    if (t.kind === 'more') { k = 1.6; understood.push(t.text); continue }
    if (t.kind === 'less') { k = 0.5; understood.push(t.text); continue }
    if (t.kind === 'not') { negate = true; understood.push(t.text); continue }
    if (t.kind === 'colour') {
      // Two colours running together are one between them: "rust red", "blue green".
      const prev = list[i - 1]
      const mixed = prev?.kind === 'colour' && colour ? mixHex(colour, t.hex) : undefined
      colour = mixed ?? t.hex
      // Shade words just before it.
      for (let j = i - 1; j >= 0 && (list[j].kind === 'shade' || list[j].kind === 'more' || list[j].kind === 'less'); j--) {
        const s = list[j]
        if (s.kind === 'shade') {
          const strength = j > 0 && list[j - 1].kind === 'more' ? 1.6 : j > 0 && list[j - 1].kind === 'less' ? 0.5 : 1
          colour = shade(colour, s.shade, strength)
        }
      }
      understood.push(t.text)
    } else if (t.kind === 'adj') {
      let name = t.adj
      if (negate) {
        const opp = ADJECTIVES[name]?.opposite
        if (!opp) { ignored.push(`not ${t.text}`); negate = false; k = 1; continue }
        name = opp
      }
      ADJECTIVES[name].change(look, k)
      understood.push(negate ? `not ${t.text}` : t.text)
    } else if (t.kind === 'unknown') {
      ignored.push(t.text)
    }
    if (t.kind !== 'shade') { k = 1; negate = false }
  }

  // Shade words that came without a colour shade the material's own.
  const lone = list.filter((t, i) => t.kind === 'shade' && !list.slice(i + 1).some((u) => u.kind === 'colour'))
  for (const t of lone) {
    if (t.kind !== 'shade') continue
    const idx = list.indexOf(t)
    const strength = idx > 0 && list[idx - 1].kind === 'more' ? 1.6 : idx > 0 && list[idx - 1].kind === 'less' ? 0.5 : 1
    look.color = shade(look.color, t.shade, strength)
    recolour(look.material, (c) => shade(c, t.shade, strength))
    if (look.material.subsurfaceColor) look.material.subsurfaceColor = shade(look.material.subsurfaceColor, t.shade, strength)
    understood.push(t.text)
  }
  for (const t of list) if (t.kind === 'shade' && !lone.includes(t)) understood.push(t.text)

  if (colour) {
    if (isGlass(look) && look.finish !== 'glow') {
      // Coloured glass is tinted through, not painted on: about the colour named through a hand-sized piece.
      look.material.attenuationColor = colour
      look.material.attenuationDistance = Math.min(look.material.attenuationDistance ?? 70, 70)
    } else {
      if (base && NATURAL.has(base)) colour = natural(colour)
      // Light scattered inside takes the colour too, a little lighter.
      if (look.material.subsurfaceColor) look.material.subsurfaceColor = tint(look.material.subsurfaceColor, colour, look.color)
      // The pattern takes the colour where it used the material's own colour; failing that, all of it.
      const own = look.color
      if (usesColour(look.material, own)) recolour(look.material, (c) => (c.toLowerCase() === own.toLowerCase() ? colour! : c))
      else recolour(look.material, (c) => tint(c, colour!, baseColour))
      look.color = colour
    }
  }

  const material = Object.keys(look.material).length ? look.material : undefined
  return { finish: look.finish, color: look.color, ...(material ? { material } : {}), ...(base ? { base } : {}), understood: [...new Set(understood)], ignored: [...new Set(ignored)] }
}
