// Downloads Google Fonts for the renderer (its content security policy keeps
// it off the network). Files are cached in the app's data folder, so a font
// fetched once also works offline.

import { app } from 'electron'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FontData, FontFaceData } from '../shared/ipc'

// A current desktop browser agent: Google serves WOFF2 with unicode-range subsets to it.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'
const SUBSETS = new Set(['latin', 'latin-ext'])

function cacheDir(): string {
  return join(app.getPath('userData'), 'fonts')
}

async function getText(url: string): Promise<{ ok: boolean; status: number; text: string }> {
  const res = await fetch(url, { headers: { 'User-Agent': UA } })
  return { ok: res.ok, status: res.status, text: await res.text() }
}

interface Block {
  subset: string | null
  style: string
  weight: string
  url: string
  range?: string
}

function parseCss(css: string): Block[] {
  const out: Block[] = []
  const re = /(?:\/\*\s*([\w-]+)\s*\*\/\s*)?@font-face\s*{([^}]*)}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(css))) {
    const body = m[2]
    const url = /src:\s*url\(([^)]+)\)/.exec(body)?.[1]?.replace(/['"]/g, '')
    if (!url) continue
    out.push({
      subset: m[1] ?? null,
      style: /font-style:\s*(\w+)/.exec(body)?.[1] ?? 'normal',
      weight: /font-weight:\s*([\d ]+)/.exec(body)?.[1]?.trim() ?? '400',
      url,
      range: /unicode-range:\s*([^;]+);/.exec(body)?.[1]?.trim()
    })
  }
  return out
}

export async function fetchGoogleFont(family: string, weights: number[], italic: boolean): Promise<FontData> {
  const name = family.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9 ]{0,60}$/.test(name)) throw new Error(`"${family}" is not a font family name.`)
  const ws = [...new Set(weights.filter((w) => Number.isInteger(w) && w >= 100 && w <= 900))].sort((a, b) => a - b)
  const fam = encodeURIComponent(name).replace(/%20/g, '+')
  const axis = ws.length
    ? italic
      ? `:ital,wght@${[...ws.map((w) => `0,${w}`), ...ws.map((w) => `1,${w}`)].join(';')}`
      : `:wght@${ws.join(';')}`
    : ''
  let res = await getText(`https://fonts.googleapis.com/css2?family=${fam}${axis}&display=swap`)
  // Static families don't have every weight; ask for the family's default instead.
  if (!res.ok && axis) res = await getText(`https://fonts.googleapis.com/css2?family=${fam}&display=swap`)
  if (!res.ok) {
    throw new Error(res.status === 400 ? `Google Fonts has no family called "${name}". Check the spelling at fonts.google.com.` : `Google Fonts answered ${res.status}.`)
  }
  let blocks = parseCss(res.text)
  if (blocks.some((b) => b.subset)) blocks = blocks.filter((b) => !b.subset || SUBSETS.has(b.subset))
  if (!blocks.length) throw new Error(`Google Fonts returned no font files for "${name}".`)
  const dir = cacheDir()
  await mkdir(dir, { recursive: true })
  const faces: FontFaceData[] = []
  for (const b of blocks.slice(0, 40)) {
    const file = join(dir, `${name.replace(/\s+/g, '_')}-${b.style}-${b.weight.replace(/\s+/g, '_')}-${b.subset ?? 'all'}.woff2`)
    let data: Uint8Array
    try {
      data = new Uint8Array(await readFile(file))
    } catch {
      const r = await fetch(b.url, { headers: { 'User-Agent': UA } })
      if (!r.ok) continue
      data = new Uint8Array(await r.arrayBuffer())
      await writeFile(file, data).catch(() => undefined)
    }
    faces.push({ weight: b.weight, style: b.style, unicodeRange: b.range, data })
  }
  if (!faces.length) throw new Error(`The font files for "${name}" could not be downloaded.`)
  return { family: name, faces }
}

/**
 * One face of a Google font as a TrueType file, for 3D text: glyph outlines
 * need TrueType or OpenType, which Google serves to clients that aren't
 * browsers. Cached like the other fonts.
 */
export async function fetchGoogleFontOutline(family: string, weight: number, italic: boolean): Promise<{ family: string; data: Uint8Array }> {
  const name = family.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9 ]{0,60}$/.test(name)) throw new Error(`"${family}" is not a font family name.`)
  const w = Number.isInteger(weight) && weight >= 100 && weight <= 900 ? weight : 700
  const dir = cacheDir()
  const file = join(dir, `${name.replace(/\s+/g, '_')}-${italic ? 'italic' : 'normal'}-${w}.ttf`)
  try {
    return { family: name, data: new Uint8Array(await readFile(file)) }
  } catch {
    /* not cached yet */
  }
  const fam = encodeURIComponent(name).replace(/%20/g, '+')
  const css = async (url: string): Promise<{ ok: boolean; status: number; text: string }> => {
    const res = await fetch(url, { headers: { 'User-Agent': 'sxpaint' } })
    return { ok: res.ok, status: res.status, text: await res.text() }
  }
  let res = await css(`https://fonts.googleapis.com/css2?family=${fam}:${italic ? `ital,wght@1,${w}` : `wght@${w}`}`)
  // Static families don't have every weight; take the family's default instead.
  if (!res.ok) res = await css(`https://fonts.googleapis.com/css2?family=${fam}`)
  if (!res.ok) {
    throw new Error(res.status === 400 ? `Google Fonts has no family called "${name}". Check the spelling at fonts.google.com.` : `Google Fonts answered ${res.status}.`)
  }
  const url = /src:\s*url\(([^)]+)\)\s*format\(['"]?(truetype|opentype)['"]?\)/.exec(res.text)?.[1]?.replace(/['"]/g, '')
  if (!url) throw new Error(`Google Fonts sent no TrueType file for "${name}".`)
  const r = await fetch(url)
  if (!r.ok) throw new Error(`The font file for "${name}" could not be downloaded (${r.status}).`)
  const data = new Uint8Array(await r.arrayBuffer())
  await mkdir(dir, { recursive: true })
  await writeFile(file, data).catch(() => undefined)
  return { family: name, data }
}
