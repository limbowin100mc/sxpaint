export interface RGBA {
  r: number // 0-255
  g: number
  b: number
  a: number // 0-1
}

export interface HSV {
  h: number // 0-360
  s: number // 0-1
  v: number // 0-1
}

export const BLACK: RGBA = { r: 0, g: 0, b: 0, a: 1 }
export const WHITE: RGBA = { r: 255, g: 255, b: 255, a: 1 }

const clamp255 = (n: number): number => Math.max(0, Math.min(255, Math.round(n)))

export function rgba(r: number, g: number, b: number, a = 1): RGBA {
  return { r: clamp255(r), g: clamp255(g), b: clamp255(b), a: Math.max(0, Math.min(1, a)) }
}

export function toCss(c: RGBA, alphaMul = 1): string {
  return `rgba(${c.r},${c.g},${c.b},${+(c.a * alphaMul).toFixed(4)})`
}

export function toHex(c: RGBA, withAlpha = false): string {
  const h = (n: number): string => clamp255(n).toString(16).padStart(2, '0')
  const base = `#${h(c.r)}${h(c.g)}${h(c.b)}`
  return withAlpha && c.a < 1 ? base + h(c.a * 255) : base
}

const NAMED: Record<string, string> = {
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', lime: '#00ff00', blue: '#0000ff',
  yellow: '#ffff00', cyan: '#00ffff', aqua: '#00ffff', magenta: '#ff00ff', fuchsia: '#ff00ff',
  gray: '#808080', grey: '#808080', silver: '#c0c0c0', maroon: '#800000', olive: '#808000',
  navy: '#000080', purple: '#800080', teal: '#008080', orange: '#ffa500', pink: '#ffc0cb',
  brown: '#a52a2a', gold: '#ffd700', skyblue: '#87ceeb', violet: '#ee82ee', indigo: '#4b0082',
  transparent: '#00000000'
}

let probe: CanvasRenderingContext2D | null = null

/** Parses any CSS color (hex, rgb(), hsl(), names). Returns null if invalid. */
export function parseColor(input: string): RGBA | null {
  const s = input.trim().toLowerCase()
  if (!s) return null
  const named = NAMED[s]
  const hex = (named ?? s).replace(/^#/, '')
  if (/^[0-9a-f]{3,8}$/.test(hex) && [3, 4, 6, 8].includes(hex.length) && (named || s.startsWith('#') || /^[0-9a-f]{6}$/.test(hex))) {
    const full = hex.length <= 4 ? [...hex].map((ch) => ch + ch).join('') : hex
    const n = (i: number): number => parseInt(full.slice(i, i + 2), 16)
    return { r: n(0), g: n(2), b: n(4), a: full.length === 8 ? n(6) / 255 : 1 }
  }
  // Fall back to the browser's parser for rgb()/hsl()/etc.
  if (!probe) probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  if (!probe) return null
  probe.fillStyle = '#010203'
  probe.fillStyle = s
  const parsed = String(probe.fillStyle)
  if (parsed === '#010203' && s !== '#010203') return null
  if (parsed.startsWith('#')) return parseColor(parsed)
  const m = parsed.match(/rgba?\(([^)]+)\)/)
  if (!m) return null
  const [r, g, b, a] = m[1].split(',').map((v) => parseFloat(v))
  return { r, g, b, a: a ?? 1 }
}

export function rgbToHsv({ r, g, b }: RGBA): HSV {
  const rn = r / 255, gn = g / 255, bn = b / 255
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn)
  const d = max - min
  let h = 0
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6
    else if (max === gn) h = (bn - rn) / d + 2
    else h = (rn - gn) / d + 4
    h *= 60
    if (h < 0) h += 360
  }
  return { h, s: max === 0 ? 0 : d / max, v: max }
}

export function hsvToRgb({ h, s, v }: HSV, a = 1): RGBA {
  const c = v * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = v - c
  let r = 0, g = 0, b = 0
  if (h < 60) [r, g, b] = [c, x, 0]
  else if (h < 120) [r, g, b] = [x, c, 0]
  else if (h < 180) [r, g, b] = [0, c, x]
  else if (h < 240) [r, g, b] = [0, x, c]
  else if (h < 300) [r, g, b] = [x, 0, c]
  else [r, g, b] = [c, 0, x]
  return rgba((r + m) * 255, (g + m) * 255, (b + m) * 255, a)
}

/** WCAG relative luminance, 0-1. */
export function luminance({ r, g, b }: RGBA): number {
  const ch = (n: number): number => {
    const s = n / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)
}

export function contrastRatio(a: RGBA, b: RGBA): number {
  const la = luminance(a), lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

export function sameColor(a: RGBA, b: RGBA): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b && Math.abs(a.a - b.a) < 0.004
}

export function mix(a: RGBA, b: RGBA, t: number): RGBA {
  return rgba(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t, a.a + (b.a - a.a) * t)
}
