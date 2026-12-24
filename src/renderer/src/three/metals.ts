// Every metal in practical use, and the ways metal is finished. Any metal
// takes any finish: metalLook('titanium', 'brushed').
//
// A metal's colour is what it reflects straight on, in linear light. Those
// marked `known` follow published optical measurements; the others (most
// alloys, the rarer elements) are set by eye between metals that are known.

import { Color } from 'three'
import type { METAL_FINISHES_3D } from '../../../shared/protocol'
import type { LibraryMaterial } from './materials'
import type { CraftData, MaterialData } from './types'

export type MetalGroup = 'Pure metals' | 'Steel and iron' | 'Aluminium and light alloys' | 'Copper alloys' | 'Precious alloys' | 'Technical alloys' | 'Coatings'
export type MetalFinish = (typeof METAL_FINISHES_3D)[number]

export interface Metal {
  id: string
  label: string
  group: MetalGroup
  /** Linear reflectance straight on: red, green, blue. */
  f0: [number, number, number]
  /** How it usually comes. */
  finish: MetalFinish
  known?: boolean
  /** The colour it corrodes to. Default: a brown grey. */
  patina?: string
}

const RUST = '#7c3f1e', VERDIGRIS = '#5f9a84', BROWN = '#4b3626', DULL = '#77756f', BLACK = '#2b2826', CHALK = '#b7b8b4'

type Row = [id: string, label: string, r: number, g: number, b: number, finish: MetalFinish, patina?: string, known?: 1]
const rows = (group: MetalGroup, list: Row[]): Metal[] =>
  list.map(([id, label, r, g, b, finish, patina, known]) => ({ id, label, group, f0: [r, g, b], finish, ...(patina ? { patina } : {}), ...(known ? { known: true } : {}) }))

export const METALS: Metal[] = [
  ...rows('Pure metals', [
    ['aluminium', 'Aluminium', 0.912, 0.914, 0.920, 'satin', CHALK, 1],
    ['antimony', 'Antimony', 0.56, 0.57, 0.58, 'cast', DULL],
    ['beryllium', 'Beryllium', 0.53, 0.52, 0.51, 'satin', DULL],
    ['bismuth', 'Bismuth', 0.62, 0.57, 0.54, 'cast', DULL],
    ['cadmium', 'Cadmium', 0.80, 0.81, 0.82, 'satin', DULL],
    ['cerium', 'Cerium', 0.56, 0.53, 0.48, 'cast', '#8a8058'],
    ['caesium', 'Caesium', 0.86, 0.74, 0.42, 'polished', DULL],
    ['chromium', 'Chromium', 0.654, 0.685, 0.701, 'mirror', DULL, 1],
    ['cobalt', 'Cobalt', 0.662, 0.655, 0.634, 'polished', DULL, 1],
    ['pure-copper', 'Copper, pure', 0.95, 0.64, 0.54, 'polished', VERDIGRIS, 1],
    ['gallium', 'Gallium', 0.78, 0.79, 0.81, 'mirror', DULL],
    ['germanium', 'Germanium', 0.47, 0.48, 0.44, 'polished', DULL],
    ['gold-24k', 'Gold, 24 karat', 1.00, 0.71, 0.29, 'polished', '#7a5420', 1],
    ['hafnium', 'Hafnium', 0.50, 0.47, 0.44, 'satin', DULL],
    ['indium', 'Indium', 0.80, 0.79, 0.77, 'satin', DULL],
    ['iridium', 'Iridium', 0.78, 0.76, 0.72, 'polished', DULL],
    ['iron', 'Iron', 0.531, 0.512, 0.496, 'satin', RUST, 1],
    ['lead', 'Lead', 0.60, 0.60, 0.62, 'cast', '#8d8f90'],
    ['magnesium', 'Magnesium', 0.80, 0.80, 0.79, 'cast', CHALK],
    ['manganese', 'Manganese', 0.52, 0.50, 0.48, 'cast', BROWN],
    ['mercury', 'Mercury', 0.781, 0.779, 0.779, 'mirror', DULL, 1],
    ['molybdenum', 'Molybdenum', 0.55, 0.54, 0.53, 'turned', DULL],
    ['nickel', 'Nickel', 0.697, 0.641, 0.563, 'polished', '#6f7a5e', 1],
    ['niobium', 'Niobium', 0.52, 0.49, 0.47, 'satin', '#5a4f86'],
    ['osmium', 'Osmium', 0.48, 0.48, 0.53, 'polished', DULL],
    ['palladium', 'Palladium', 0.733, 0.697, 0.652, 'polished', DULL, 1],
    ['platinum', 'Platinum', 0.765, 0.730, 0.676, 'polished', DULL, 1],
    ['rhenium', 'Rhenium', 0.52, 0.51, 0.50, 'satin', DULL],
    ['rhodium', 'Rhodium', 0.78, 0.76, 0.74, 'mirror', DULL],
    ['ruthenium', 'Ruthenium', 0.69, 0.68, 0.67, 'polished', DULL],
    ['silicon', 'Silicon', 0.345, 0.369, 0.426, 'mirror', DULL, 1],
    ['fine-silver', 'Silver, fine', 0.962, 0.949, 0.922, 'polished', BLACK, 1],
    ['tantalum', 'Tantalum', 0.50, 0.45, 0.42, 'satin', DULL],
    ['tin', 'Tin', 0.75, 0.74, 0.72, 'satin', DULL],
    ['titanium', 'Titanium', 0.542, 0.497, 0.449, 'satin', DULL, 1],
    ['tungsten', 'Tungsten', 0.504, 0.496, 0.478, 'turned', DULL, 1],
    ['uranium', 'Uranium', 0.47, 0.45, 0.42, 'turned', '#3a3426'],
    ['vanadium', 'Vanadium', 0.53, 0.52, 0.52, 'satin', DULL],
    ['zinc', 'Zinc', 0.66, 0.69, 0.71, 'satin', CHALK],
    ['zirconium', 'Zirconium', 0.52, 0.49, 0.45, 'satin', BLACK]
  ]),
  ...rows('Steel and iron', [
    ['stainless-304', 'Stainless steel 304', 0.60, 0.585, 0.56, 'brushed', '#7a5a3c'],
    ['stainless-316', 'Stainless steel 316', 0.62, 0.605, 0.58, 'satin', '#7a5a3c'],
    ['surgical-steel', 'Surgical steel', 0.63, 0.62, 0.60, 'polished', '#7a5a3c'],
    ['mild-steel', 'Mild steel', 0.54, 0.525, 0.51, 'satin', RUST],
    ['carbon-steel', 'Carbon steel', 0.50, 0.49, 0.475, 'satin', RUST],
    ['tool-steel', 'Tool steel', 0.47, 0.465, 0.46, 'turned', RUST],
    ['spring-steel', 'Spring steel', 0.42, 0.42, 0.43, 'satin', RUST],
    ['chromoly-steel', 'Chromoly steel', 0.49, 0.48, 0.47, 'turned', RUST],
    ['maraging-steel', 'Maraging steel', 0.55, 0.53, 0.50, 'turned', RUST],
    ['weathering-steel', 'Weathering steel', 0.46, 0.44, 0.42, 'corroded', '#8a451f'],
    ['blued-steel', 'Blued steel', 0.055, 0.075, 0.135, 'polished', RUST],
    ['black-oxide-steel', 'Black oxide steel', 0.045, 0.045, 0.048, 'satin', RUST],
    ['gunmetal-grey', 'Gunmetal grey', 0.115, 0.125, 0.14, 'satin', RUST],
    ['galvanised-steel', 'Galvanised steel', 0.60, 0.63, 0.65, 'cast', CHALK],
    ['cast-iron', 'Cast iron', 0.20, 0.195, 0.19, 'cast', RUST],
    ['ductile-iron', 'Ductile iron', 0.26, 0.255, 0.25, 'cast', RUST],
    ['wrought-iron', 'Wrought iron', 0.10, 0.098, 0.096, 'hammered', RUST],
    ['pig-iron', 'Pig iron', 0.31, 0.30, 0.29, 'cast', RUST]
  ]),
  ...rows('Aluminium and light alloys', [
    ['aluminium-6061', 'Aluminium 6061', 0.86, 0.865, 0.875, 'turned', CHALK],
    ['aluminium-7075', 'Aluminium 7075', 0.83, 0.83, 0.835, 'turned', CHALK],
    ['cast-aluminium', 'Cast aluminium', 0.72, 0.725, 0.73, 'cast', CHALK],
    ['duralumin', 'Duralumin', 0.80, 0.80, 0.80, 'satin', CHALK],
    ['aluminium-lithium', 'Aluminium-lithium', 0.84, 0.845, 0.86, 'satin', CHALK],
    ['magnesium-az91', 'Magnesium AZ91', 0.70, 0.70, 0.69, 'cast', CHALK],
    ['electron-alloy', 'Elektron (magnesium)', 0.66, 0.66, 0.65, 'cast', CHALK],
    ['titanium-grade-5', 'Titanium grade 5', 0.51, 0.475, 0.435, 'satin', DULL],
    ['titanium-aluminide', 'Titanium aluminide', 0.56, 0.54, 0.52, 'satin', DULL],
    ['zamak', 'Zamak (zinc casting)', 0.68, 0.71, 0.73, 'cast', CHALK]
  ]),
  ...rows('Copper alloys', [
    ['brass', 'Brass 70/30', 0.90, 0.74, 0.37, 'polished', BROWN],
    ['yellow-brass', 'Yellow brass', 0.90, 0.76, 0.40, 'polished', BROWN],
    ['red-brass', 'Red brass', 0.92, 0.68, 0.40, 'polished', VERDIGRIS],
    ['naval-brass', 'Naval brass', 0.89, 0.75, 0.43, 'satin', VERDIGRIS],
    ['muntz-metal', 'Muntz metal', 0.88, 0.74, 0.40, 'satin', BROWN],
    ['nordic-gold', 'Nordic gold', 0.91, 0.75, 0.44, 'satin', BROWN],
    ['tin-bronze', 'Tin bronze', 0.80, 0.58, 0.37, 'satin', VERDIGRIS],
    ['phosphor-bronze', 'Phosphor bronze', 0.84, 0.56, 0.38, 'turned', VERDIGRIS],
    ['aluminium-bronze', 'Aluminium bronze', 0.88, 0.71, 0.41, 'turned', BROWN],
    ['silicon-bronze', 'Silicon bronze', 0.82, 0.58, 0.40, 'cast', VERDIGRIS],
    ['bell-metal', 'Bell metal', 0.74, 0.59, 0.41, 'cast', VERDIGRIS],
    ['statuary-bronze', 'Statuary bronze', 0.20, 0.125, 0.075, 'satin', VERDIGRIS],
    ['gunmetal-bronze', 'Gunmetal (red bronze)', 0.80, 0.56, 0.38, 'cast', VERDIGRIS],
    ['beryllium-copper', 'Beryllium copper', 0.91, 0.66, 0.46, 'satin', BROWN],
    ['nickel-silver', 'Nickel silver', 0.72, 0.68, 0.59, 'polished', VERDIGRIS],
    ['cupronickel', 'Cupronickel', 0.73, 0.67, 0.59, 'satin', VERDIGRIS],
    ['constantan', 'Constantan', 0.72, 0.64, 0.54, 'satin', BROWN]
  ]),
  ...rows('Precious alloys', [
    ['gold-22k', 'Gold, 22 karat', 1.00, 0.71, 0.32, 'polished', '#7a5420'],
    ['gold-18k', 'Yellow gold, 18 karat', 0.98, 0.72, 0.37, 'polished', '#7a5420'],
    ['gold-14k', 'Yellow gold, 14 karat', 0.94, 0.72, 0.43, 'polished', BROWN],
    ['gold-10k', 'Yellow gold, 10 karat', 0.90, 0.72, 0.48, 'polished', BROWN],
    ['rose-gold', 'Rose gold, 18 karat', 0.95, 0.62, 0.48, 'polished', BROWN],
    ['red-gold', 'Red gold', 0.94, 0.55, 0.41, 'polished', BROWN],
    ['white-gold', 'White gold, 18 karat', 0.80, 0.76, 0.68, 'polished', DULL],
    ['green-gold', 'Green gold', 0.91, 0.84, 0.50, 'polished', BROWN],
    ['champagne-gold', 'Champagne gold', 0.90, 0.77, 0.60, 'satin', BROWN],
    ['purple-gold', 'Purple gold', 0.46, 0.22, 0.33, 'polished', BLACK],
    ['blue-gold', 'Blue gold', 0.30, 0.36, 0.47, 'polished', BLACK],
    ['electrum', 'Electrum', 0.96, 0.82, 0.52, 'polished', BROWN],
    ['sterling-silver', 'Sterling silver', 0.95, 0.93, 0.89, 'polished', BLACK],
    ['britannia-silver', 'Britannia silver', 0.955, 0.94, 0.905, 'polished', BLACK],
    ['coin-silver', 'Coin silver', 0.93, 0.90, 0.85, 'satin', BLACK],
    ['platinum-950', 'Platinum 950', 0.75, 0.715, 0.665, 'polished', DULL],
    ['palladium-950', 'Palladium 950', 0.72, 0.685, 0.64, 'polished', DULL],
    ['pewter', 'Pewter', 0.58, 0.575, 0.56, 'satin', BLACK]
  ]),
  ...rows('Technical alloys', [
    ['inconel', 'Inconel', 0.60, 0.565, 0.52, 'heat-tinted', DULL],
    ['hastelloy', 'Hastelloy', 0.61, 0.58, 0.54, 'satin', DULL],
    ['monel', 'Monel', 0.67, 0.625, 0.56, 'satin', VERDIGRIS],
    ['invar', 'Invar', 0.60, 0.575, 0.54, 'turned', RUST],
    ['kovar', 'Kovar', 0.61, 0.585, 0.55, 'satin', RUST],
    ['nichrome', 'Nichrome', 0.60, 0.57, 0.53, 'satin', DULL],
    ['nitinol', 'Nitinol', 0.56, 0.53, 0.50, 'satin', '#4a5a86'],
    ['cobalt-chrome', 'Cobalt-chrome', 0.65, 0.65, 0.645, 'polished', DULL],
    ['stellite', 'Stellite', 0.60, 0.595, 0.585, 'satin', DULL],
    ['tungsten-carbide', 'Tungsten carbide', 0.40, 0.40, 0.41, 'mirror', DULL],
    ['tungsten-heavy-alloy', 'Tungsten heavy alloy', 0.49, 0.48, 0.465, 'turned', DULL],
    ['liquid-metal', 'Amorphous metal', 0.62, 0.61, 0.60, 'mirror', DULL],
    ['solder', 'Solder', 0.70, 0.70, 0.69, 'cast', DULL],
    ['babbitt', 'Babbitt metal', 0.67, 0.665, 0.65, 'turned', DULL]
  ]),
  ...rows('Coatings', [
    ['hard-chrome', 'Hard chrome plating', 0.60, 0.63, 0.65, 'mirror', DULL],
    ['black-chrome', 'Black chrome', 0.075, 0.077, 0.084, 'mirror', DULL],
    ['bright-nickel', 'Bright nickel plating', 0.71, 0.66, 0.59, 'mirror', DULL],
    ['black-nickel', 'Black nickel', 0.13, 0.125, 0.125, 'polished', DULL],
    ['yellow-zinc', 'Yellow zinc plating', 0.72, 0.64, 0.40, 'satin', CHALK],
    ['gold-plate', 'Gold plating', 1.00, 0.70, 0.30, 'mirror', '#7a5420'],
    ['titanium-nitride', 'Titanium nitride', 0.83, 0.62, 0.30, 'polished', BROWN],
    ['zirconium-nitride', 'Zirconium nitride', 0.84, 0.74, 0.47, 'polished', BROWN],
    ['titanium-carbonitride', 'Titanium carbonitride', 0.40, 0.30, 0.32, 'satin', DULL],
    ['chromium-nitride', 'Chromium nitride', 0.53, 0.52, 0.51, 'satin', DULL],
    ['diamond-like-carbon', 'Diamond-like carbon', 0.052, 0.052, 0.056, 'polished', DULL],
    ['black-pvd', 'Black PVD', 0.038, 0.038, 0.041, 'satin', DULL]
  ])
]

/** Every finish: its settings, and what they do to the colour. */
export const METAL_FINISHES: { id: MetalFinish; label: string; hint: string; words: string[]; look: (m: Metal) => MaterialData; paint?: string }[] = [
  { id: 'mirror', label: 'Mirror', hint: 'Lapped until it reflects like a mirror.', words: ['mirror', 'mirrored', 'lapped', 'plated'], look: () => ({ roughness: 0.03 }) },
  { id: 'polished', label: 'Polished', hint: 'Bright, a little soft.', words: ['polished', 'shiny', 'buffed'], look: () => ({ roughness: 0.12 }) },
  { id: 'satin', label: 'Satin', hint: 'An even, quiet sheen.', words: ['satin', 'matte', 'matt'], look: () => ({ roughness: 0.3 }) },
  { id: 'brushed', label: 'Brushed', hint: 'Fine straight lines.', words: ['brushed', 'linished', 'grained'], look: () => ({ roughness: 0.24, anisotropy: 0.45, craft: craft('brushed') }) },
  { id: 'turned', label: 'Turned', hint: 'Fine rings from a lathe.', words: ['turned', 'machined', 'lathed', 'spun'], look: () => ({ roughness: 0.2, anisotropy: 0.42, craft: craft('turned') }) },
  { id: 'blasted', label: 'Blasted', hint: 'Even, very fine grain.', words: ['blasted', 'bead blasted', 'sandblasted', 'frosted'], look: () => ({ roughness: 0.42, craft: craft('blasted') }) },
  { id: 'cast', label: 'Cast', hint: 'As it comes out of the mould.', words: ['cast', 'raw', 'rough'], look: () => ({ roughness: 0.46, craft: craft('cast') }) },
  { id: 'hammered', label: 'Hammered', hint: 'Shallow round dents.', words: ['hammered', 'beaten', 'forged'], look: () => ({ roughness: 0.2, craft: craft('hammered') }) },
  { id: 'anodised', label: 'Anodised', hint: 'Coloured through, with a fine grain. Takes a colour.', words: ['anodised', 'anodized'], paint: '#a8201f', look: () => ({ roughness: 0.2, craft: craft('blasted', { depth: 0.12 }) }) },
  { id: 'heat-tinted', label: 'Heat tinted', hint: 'Straw, purple and blue from heat, along its axis.', words: ['heat tinted', 'heat blued', 'burnt', 'tempered', 'burned'], look: () => ({ roughness: 0.2, anisotropy: 0.3, craft: craft('turned', { depth: 0.2, heat: 0.95 }) }) },
  { id: 'lacquered', label: 'Lacquered', hint: 'Under a clear coat.', words: ['lacquered', 'clear coated', 'varnished'], look: () => ({ roughness: 0.22, clearcoat: 1, clearcoatRoughness: 0.03 }) },
  { id: 'painted', label: 'Painted', hint: 'Smooth gloss paint. Takes a colour.', words: ['painted'], paint: '#2b2d30', look: () => ({ metalness: 0, roughness: 0.42, clearcoat: 1, clearcoatRoughness: 0.05 }) },
  { id: 'powder-coated', label: 'Powder coated', hint: 'Tough, faintly orange-peeled paint. Takes a colour.', words: ['powder coated'], paint: '#1c1d1f', look: () => ({ metalness: 0, roughness: 0.5, craft: craft('cast', { depth: 0.16 }) }) },
  { id: 'worn', label: 'Worn', hint: 'Scratched and dulled by use.', words: ['worn', 'scratched', 'used'], look: () => ({ roughness: 0.22, craft: craft('plain', { scratches: 0.8 }) }) },
  { id: 'aged', label: 'Aged', hint: 'Patches of patina or rust, by the metal.', words: ['aged', 'old', 'antique', 'weathered', 'tarnished', 'patinated'], look: (m) => ({ roughness: 0.3, craft: craft('plain', { scratches: 0.4, tarnish: 0.42, tarnishColor: m.patina ?? DULL }) }) },
  { id: 'corroded', label: 'Corroded', hint: 'Nearly all of it patina or rust.', words: ['corroded', 'rusty', 'rusted', 'oxidised', 'oxidized'], look: (m) => ({ roughness: 0.45, craft: craft('cast', { depth: 0.3, tarnish: 0.92, tarnishColor: m.patina ?? DULL }) }) }
]

function craft(kind: CraftData['kind'], more: Partial<CraftData> = {}): CraftData {
  return { kind, ...more }
}

/** Common names, and the metal they mean. */
const NAMES: Record<string, string> = {
  gold: 'gold-18k', silver: 'sterling-silver', copper: 'pure-copper', bronze: 'tin-bronze', steel: 'mild-steel', 'stainless steel': 'stainless-304', stainless: 'stainless-304',
  chrome: 'hard-chrome', aluminum: 'aluminium', 'cast aluminum': 'cast-aluminium', '6061 aluminum': 'aluminium-6061', '7075 aluminum': 'aluminium-7075', 'corten steel': 'weathering-steel', corten: 'weathering-steel',
  'cor ten': 'weathering-steel', gunmetal: 'gunmetal-grey', 'white gold': 'white-gold', 'yellow gold': 'gold-18k', 'pink gold': 'rose-gold', 'black steel': 'black-oxide-steel', 'galvanized steel': 'galvanised-steel',
  'german silver': 'nickel-silver', cesium: 'caesium', dlc: 'diamond-like-carbon', carbide: 'tungsten-carbide', 'ti 6al 4v': 'titanium-grade-5'
}

const plainWords = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const byName = new Map<string, Metal>()
for (const m of METALS) for (const n of [m.id, m.label, m.label.split(',').reverse().join(' ')]) byName.set(plainWords(n), m)
for (const [n, id] of Object.entries(NAMES)) byName.set(n, METALS.find((m) => m.id === id)!)

export const findMetal = (name: string): Metal | undefined => byName.get(plainWords(name))
export const findMetalFinish = (name: string): MetalFinish | undefined => {
  const n = plainWords(name)
  return METAL_FINISHES.find((f) => plainWords(f.id) === n || f.words.includes(n))?.id
}

/** Colours that anodising, paint and powder coat are named with. */
const PAINTS: Record<string, string> = {
  black: '#33353a', clear: '#c9cbce', natural: '#c9cbce', silver: '#c9cbce', grey: '#5b5f64', gray: '#5b5f64', gunmetal: '#33373c', white: '#e8e9ea', red: '#a8201f', orange: '#c8440c',
  gold: '#c08a2c', champagne: '#c3a57c', bronze: '#6e4a2c', yellow: '#d8a512', green: '#1f6b3a', blue: '#1746a0', purple: '#4f2a8c', pink: '#c2437f'
}
const TAKES_COLOUR = new Set<MetalFinish>(['anodised', 'painted', 'powder-coated'])

/**
 * A metal in words. On top of a metal and a finish, "black anodised aluminium"
 * names a colour and "satin black anodised", "turned black anodised" how it
 * was worked before. Null when a word is left over.
 */
export function metalFromWords(text: string): { metal: Metal; finish?: MetalFinish; color?: string; under?: MetalFinish } | null {
  const simple = metalAndFinish(text)
  // Gold and bronze can't be anodised: there they are the colour of the aluminium.
  if (simple && !(simple.finish === 'anodised' && Object.keys(PAINTS).some((name) => byName.get(name) === simple.metal))) return simple
  let left = plainWords(text), color: string | undefined, finish: MetalFinish | undefined
  const take = (phrase: string): boolean => {
    const at = (' ' + left + ' ').indexOf(' ' + phrase + ' ')
    if (at < 0) return false
    left = (left.slice(0, at) + ' ' + left.slice(at + phrase.length)).replace(/ +/g, ' ').trim()
    return true
  }
  for (const f of METAL_FINISHES) if (!finish && TAKES_COLOUR.has(f.id) && [f.id.replace('-', ' '), ...f.words].some(take)) finish = f.id
  if (!finish) return null
  for (const [name, hex] of Object.entries(PAINTS)) if (!color && take(name)) color = hex
  // What is anodised without saying is aluminium.
  const rest = left ? metalAndFinish(left) ?? (findMetalFinish(left) ? { metal: findMetal('aluminium')!, finish: findMetalFinish(left) } : null) : { metal: findMetal('aluminium')! }
  return rest && { metal: rest.metal, finish, ...(color ? { color } : {}), ...(rest.finish ? { under: rest.finish } : {}) }
}

/** The library material for what metalFromWords found. */
export function namedLook(n: { metal: Metal; finish?: MetalFinish; color?: string; under?: MetalFinish }): LibraryMaterial {
  const look = metalLook(n.metal, n.finish, n.color)
  if (!n.under) return look
  // The colour sits on the surface as it was worked: brushed, turned, mirror.
  const under = METAL_FINISHES.find((x) => x.id === n.under)!.look(n.metal), { craft: _none, ...own } = look.material ?? {}
  return { ...look, id: `${look.id}-over-${n.under}`, label: `${look.label}, ${n.under}`, material: { ...own, ...under, ...(own.metalness !== undefined ? { metalness: own.metalness } : {}) } }
}

/**
 * A metal and a finish from their names run together, in either order:
 * "brushed titanium", "titanium-brushed", "old brass". Null when a word is left over.
 */
function metalAndFinish(text: string): { metal: Metal; finish?: MetalFinish } | null {
  const w = plainWords(text)
  const own = byName.get(w)
  if (own) return { metal: own }
  const parts = w.split(' ')
  for (let i = 1; i < parts.length; i++) {
    const a = parts.slice(0, i).join(' '), b = parts.slice(i).join(' ')
    for (const [metal, finish] of [[b, a], [a, b]]) {
      const m = byName.get(metal), f = findMetalFinish(finish)
      if (m && f) return { metal: m, finish: f }
    }
  }
  return null
}

const hex = (f0: readonly number[]): string => '#' + new Color(f0[0], f0[1], f0[2]).getHexString()

/** A metal in a finish, as a library material. `color` is for finishes that take one: anodising, paint, powder coat. */
export function metalLook(metal: Metal, finish: MetalFinish = metal.finish, color?: string): LibraryMaterial {
  const f = METAL_FINISHES.find((x) => x.id === finish)!
  return {
    id: finish === metal.finish ? metal.id : `${metal.id}-${finish}`,
    label: finish === metal.finish ? metal.label : `${metal.label}, ${f.label.toLowerCase()}`,
    finish: finish === 'mirror' || finish === 'polished' ? 'polished-metal' : 'satin-metal',
    color: color ?? f.paint ?? hex(metal.f0),
    material: f.look(metal)
  }
}

/** Carbon fibre, bare and lacquered. The colour is the fibre's own, which shines like a dark metal. */
const carbon = (id: string, label: string, kind: CraftData['kind'], more: MaterialData = {}, craftMore: Partial<CraftData> = {}): LibraryMaterial => ({
  id, label, finish: 'satin-metal', color: '#4a4c50',
  material: { roughness: 0.28, anisotropy: 0.56, clearcoat: 1, clearcoatRoughness: 0.015, ...more, craft: craft(kind, craftMore) }
})
const BARE: MaterialData = { clearcoat: 0, roughness: 0.42 }

export const CARBON_LIBRARY: LibraryMaterial[] = [
  carbon('carbon-twill', 'Carbon twill', 'twill'),
  carbon('carbon-twill-45', 'Carbon twill, on the bias', 'twill', {}, { angle: 45 }),
  carbon('carbon-plain', 'Carbon plain weave', 'plain-weave'),
  carbon('carbon-satin', 'Carbon satin weave', 'satin-weave'),
  carbon('carbon-ud', 'Carbon, one direction', 'unidirectional'),
  carbon('carbon-forged', 'Forged carbon', 'forged'),
  carbon('carbon-twill-matte', 'Carbon twill, matte', 'twill', { clearcoat: 1, clearcoatRoughness: 0.38 }),
  carbon('carbon-forged-matte', 'Forged carbon, matte', 'forged', { clearcoat: 1, clearcoatRoughness: 0.38 }),
  carbon('carbon-dry', 'Dry carbon', 'twill', BARE),
  { ...carbon('aramid-twill', 'Aramid twill', 'twill'), color: '#c79a2e', material: { roughness: 0.4, metalness: 0.45, anisotropy: 0.35, clearcoat: 1, clearcoatRoughness: 0.02, craft: craft('twill') } },
  { ...carbon('glass-fibre-twill', 'Glass fibre twill', 'twill'), color: '#cfd4cf', material: { roughness: 0.35, metalness: 0.4, anisotropy: 0.35, clearcoat: 1, clearcoatRoughness: 0.02, craft: craft('twill', { depth: 0.35 }) } }
]

/** Every metal as it usually comes, for the library. */
export const METAL_LIBRARY: LibraryMaterial[] = METALS.map((m) => metalLook(m))
