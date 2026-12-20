// Fonts beyond the system's: Google Fonts (downloaded by the main process)
// and font files from disk. Loaded fonts work in text drawn on the canvas,
// and are embedded into SVG drawn with draw_svg (an SVG drawn as an image
// can't reach the page's fonts on its own).

import { create } from 'zustand'
import { bytesToBase64 } from './io'

interface Face {
  weight: string
  style: string
  unicodeRange?: string
  mime: string
  b64: string
}

const faces = new Map<string, Face[]>()

/** Families loaded this session (for font pickers). */
export const useFonts = create<{ families: string[] }>(() => ({ families: [] }))

function remember(family: string, list: Face[]): void {
  faces.set(family.toLowerCase(), list)
  const all = new Set(useFonts.getState().families)
  all.add(family)
  useFonts.setState({ families: [...all].sort((a, b) => a.localeCompare(b)) })
}

function mimeOf(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase()
  return ext === 'otf' ? 'font/otf' : ext === 'woff' ? 'font/woff' : ext === 'woff2' ? 'font/woff2' : 'font/ttf'
}

async function register(family: string, data: Uint8Array, desc: FontFaceDescriptors): Promise<void> {
  const face = new FontFace(family, data.slice().buffer as ArrayBuffer, desc)
  await face.load()
  document.fonts.add(face)
}

/** Downloads a Google Fonts family and makes it available everywhere. */
export async function loadGoogleFont(family: string, weights: number[] = [400, 700], italic = false): Promise<{ family: string; faces: number }> {
  const api = window.sxpaint
  if (!api) throw new Error('Loading fonts needs the sxpaint desktop app.')
  const data = await api.fetchGoogleFont(family, weights, italic)
  const list: Face[] = []
  for (const f of data.faces) {
    await register(data.family, f.data, { weight: f.weight, style: f.style, ...(f.unicodeRange ? { unicodeRange: f.unicodeRange } : {}) })
    list.push({ weight: f.weight, style: f.style, unicodeRange: f.unicodeRange, mime: 'font/woff2', b64: bytesToBase64(f.data) })
  }
  remember(data.family, list)
  return { family: data.family, faces: list.length }
}

/** Loads a .ttf, .otf, .woff or .woff2 file. */
export async function loadFontFile(path: string, family?: string, weight = '400', style = 'normal'): Promise<{ family: string }> {
  const api = window.sxpaint
  if (!api) throw new Error('Loading fonts needs the sxpaint desktop app.')
  const file = await api.readFile(path)
  if (!file) throw new Error(`Couldn't read ${path}. Check that the file exists.`)
  const name = (family?.trim() || file.name.replace(/\.[^.]+$/, '').replace(/[-_](Regular|Bold|Italic|Light|Medium|Black|Thin|SemiBold|ExtraBold|VariableFont.*)$/i, '').replace(/[-_]+/g, ' ')).trim()
  await register(name, file.data, { weight, style })
  const prev = faces.get(name.toLowerCase()) ?? []
  remember(name, [...prev, { weight, style, mime: mimeOf(file.name), b64: bytesToBase64(file.data) }])
  return { family: name }
}

/** Font families named in SVG markup (attributes and CSS). */
function familiesIn(markup: string): Set<string> {
  const out = new Set<string>()
  const re = /font-family\s*[:=]\s*("([^"]*)"|'([^']*)'|([^;"'>}]+))/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(markup))) {
    const list = (m[2] ?? m[3] ?? m[4] ?? '').replace(/&quot;/g, '"')
    for (const part of list.split(',')) {
      const name = part.trim().replace(/^["']|["']$/g, '').trim()
      if (name) out.add(name.toLowerCase())
    }
  }
  return out
}

const bundled = new Map<string, Promise<string>>()

/** @font-face rules of the app's own stylesheets (the bundled fonts), as data URLs. */
async function bundledFaceCss(family: string): Promise<string> {
  const key = family.toLowerCase()
  let p = bundled.get(key)
  if (!p) {
    p = (async () => {
      const rules: string[] = []
      for (const sheet of Array.from(document.styleSheets)) {
        let list: CSSRuleList
        try {
          list = sheet.cssRules
        } catch {
          continue
        }
        for (const rule of Array.from(list)) {
          if (!(rule instanceof CSSFontFaceRule)) continue
          const fam = rule.style.getPropertyValue('font-family').replace(/["']/g, '').trim().toLowerCase()
          if (fam !== key) continue
          const src = rule.style.getPropertyValue('src')
          const url = /url\(["']?([^"')]+)["']?\)/.exec(src)?.[1]
          if (!url) continue
          try {
            const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer())
            const css = rule.cssText.replace(/src:[^;]+;/, `src: url(data:font/woff2;base64,${bytesToBase64(bytes)}) format("woff2");`)
            rules.push(css)
          } catch {
            /* unreachable font file: the system fallback will draw instead */
          }
        }
      }
      return rules.join('\n')
    })()
    bundled.set(key, p)
  }
  return p
}

/** CSS with every font the markup uses, embedded, or '' if it uses none we hold. */
export async function embeddedFontCss(markup: string): Promise<string> {
  const used = familiesIn(markup)
  const css: string[] = []
  for (const fam of used) {
    const list = faces.get(fam)
    if (list) {
      for (const f of list) {
        css.push(`@font-face{font-family:"${fam}";font-style:${f.style};font-weight:${f.weight};${f.unicodeRange ? `unicode-range:${f.unicodeRange};` : ''}src:url(data:${f.mime};base64,${f.b64});}`)
      }
    } else {
      const b = await bundledFaceCss(fam)
      if (b) css.push(b)
    }
  }
  return css.join('\n')
}

export function loadedFamilies(): string[] {
  return useFonts.getState().families
}
