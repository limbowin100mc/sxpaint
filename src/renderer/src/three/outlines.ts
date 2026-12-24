// Outlines for 3D from other things: SVG artwork, text in any font, and
// pictures (traced). Each gives filled parts, every one an outline with the
// holes cut out of it, which become extruded doodles.

import { SVGLoader } from 'three/examples/jsm/loaders/SVGLoader.js'
import type { Font } from 'opentype.js'
import type { Vec2 } from './types'

export interface OutlinePart {
  points: Vec2[]
  holes: Vec2[][]
  /** The fill colour the part had, as a hex string. */
  color?: string
}

export interface OutlineResult {
  parts: OutlinePart[]
  /** Things the source had that became nothing, for the answer. */
  skipped: string[]
}

function signedArea(pts: Vec2[]): number {
  let a = 0
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j].x - pts[i].x) * (pts[j].y + pts[i].y)
  return a / 2
}

// ── SVG ────────────────────────────────────────────────────────────────────

/** The filled shapes of SVG markup. Strokes and text aren't outlines, so they are left out (and counted). */
export function svgParts(markup: string, curveDetail = 12): OutlineResult {
  if (!/<svg[\s>]/i.test(markup)) throw new Error('svg must be SVG markup: <svg ...>...</svg>.')
  let data: ReturnType<SVGLoader['parse']>
  try {
    data = new SVGLoader().parse(markup)
  } catch (err) {
    throw new Error(`That SVG couldn't be read: ${(err as Error).message}`)
  }
  const parts: OutlinePart[] = []
  let strokes = 0
  for (const path of data.paths) {
    const style = (path.userData?.style ?? {}) as { fill?: string; fillOpacity?: number; stroke?: string }
    const filled = style.fill !== 'none' && style.fill !== 'transparent' && (style.fillOpacity ?? 1) > 0
    if (!filled) {
      if (style.stroke && style.stroke !== 'none') strokes++
      continue
    }
    const color = `#${path.color.getHexString()}`
    for (const shape of path.toShapes()) {
      const { shape: outer, holes } = shape.extractPoints(curveDetail)
      const points = outer.map((p) => ({ x: p.x, y: p.y }))
      if (points.length < 3 || Math.abs(signedArea(points)) < 1e-6) continue
      parts.push({ points, holes: holes.map((h) => h.map((p) => ({ x: p.x, y: p.y }))).filter((h) => h.length >= 3), color })
    }
  }
  const skipped: string[] = []
  if (strokes) skipped.push(`${strokes} stroke-only path${strokes === 1 ? '' : 's'} (give strokes a fill, or convert them to outlines first)`)
  if (/<text[\s>]/i.test(markup)) skipped.push('<text> elements (use add_3d_object { text } for lettering)')
  return { parts, skipped }
}

// ── Text ───────────────────────────────────────────────────────────────────

const fonts = new Map<string, Font>()

/** System fonts tried, in order, when no font is named: heavy sans faces that read well in 3D. */
const DEFAULT_FONTS = [
  'C:/Windows/Fonts/seguibl.ttf',
  'C:/Windows/Fonts/ariblk.ttf',
  'C:/Windows/Fonts/arialbd.ttf',
  '/System/Library/Fonts/Supplemental/Arial Black.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
]

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
}

async function readFont(data: Uint8Array, name: string): Promise<Font> {
  // WOFF2 is compressed with Brotli, which the outline reader can't open.
  if (data[0] === 0x77 && data[1] === 0x4f && data[2] === 0x46 && data[3] === 0x32) {
    throw new Error(`${name} is a WOFF2 file. 3D text needs a .ttf, .otf or .woff font.`)
  }
  // Loaded on first use: most documents never make 3D text.
  const { parse } = await import('opentype.js')
  try {
    return parse(toArrayBuffer(data))
  } catch (err) {
    throw new Error(`${name} couldn't be read as a font: ${(err as Error).message}`)
  }
}

async function fontFile(font: string | undefined, weight: number, italic: boolean): Promise<{ data: Uint8Array; file: string; name: string }> {
  const api = window.sxpaint
  if (!api) throw new Error('3D text needs the sxpaint desktop app.')
  if (!font) {
    for (const path of DEFAULT_FONTS) {
      const file = await api.readFile(path).catch(() => null)
      if (file) return { data: file.data, file: path, name: file.name.replace(/\.[^.]+$/, '') }
    }
    const g = await api.fetchGoogleFontOutline('Inter', weight, italic)
    return { data: g.data, file: 'Inter', name: 'Inter' }
  }
  if (/[\\/]|\.(ttf|otf|woff2?)$/i.test(font)) {
    const file = await api.readFile(font)
    if (!file) throw new Error(`Couldn't read ${font}. Check that the font file exists.`)
    return { data: file.data, file: file.name, name: file.name.replace(/\.[^.]+$/, '') }
  }
  const g = await api.fetchGoogleFontOutline(font, weight, italic)
  return { data: g.data, file: g.family, name: g.family }
}

/** The file behind a font's name, for whoever reads it elsewhere (a worker). '' is the default font. */
export async function fontBytes(font: string): Promise<ArrayBuffer> {
  const f = await fontFile(font || undefined, 700, false)
  if (f.data[0] === 0x77 && f.data[3] === 0x32) throw new Error(`${f.file} is a WOFF2 file. 3D text needs a .ttf, .otf or .woff font.`)
  return toArrayBuffer(f.data)
}

/**
 * A font for outlines: a .ttf, .otf or .woff file path, a Google Fonts family
 * name (downloaded once, then cached), or a heavy system sans when none is named.
 */
export async function outlineFont(font: string | undefined, weight = 700, italic = false): Promise<{ font: Font; name: string }> {
  const key = `${font ?? ''}|${weight}|${italic}`
  const hit = fonts.get(key)
  if (hit) return { font: hit, name: font ?? 'default' }
  const f = await fontFile(font, weight, italic)
  const out = { font: await readFont(f.data, f.file), name: f.name }
  fonts.set(key, out.font)
  return out
}

export interface TextLayout {
  /** Lines are split at \n and centred. */
  text: string
  /** Letter spacing in fractions of the font size. */
  spacing?: number
  /** Line height in fractions of the font size. Default 1.15. */
  lineHeight?: number
}

/** The letters of `text` as outlines, at a nominal 100 px font size (y down). */
export function textParts(font: Font, layout: TextLayout): OutlineResult {
  const size = 100
  const lines = layout.text.replace(/\r\n?/g, '\n').split('\n')
  const lh = (layout.lineHeight ?? 1.15) * size
  const options = { kerning: true, letterSpacing: layout.spacing ?? 0 }
  const widths = lines.map((l) => font.getAdvanceWidth(l, size, options))
  const widest = Math.max(1, ...widths)
  const d = lines
    .map((line, i) => font.getPath(line, (widest - widths[i]) / 2, i * lh, size, options).toPathData(2))
    .filter((p) => p.length > 0)
    .join(' ')
  if (!d.trim()) return { parts: [], skipped: [] }
  const missing = [...new Set([...layout.text].filter((c) => c.trim() && font.charToGlyph(c).index === 0))]
  const out = svgParts(`<svg xmlns="http://www.w3.org/2000/svg"><path fill="#000" fill-rule="nonzero" d="${d}"/></svg>`, 10)
  if (missing.length) out.skipped.push(`characters the font doesn't have: ${missing.join(' ')}`)
  return out
}

// ── Pictures ───────────────────────────────────────────────────────────────

export interface TraceOptions {
  /**
   * What counts as the shape: `alpha` (opaque pixels), `dark` or `light`
   * pixels. Default: alpha when the picture has transparency, else dark.
   */
  channel?: 'alpha' | 'dark' | 'light'
  /** 0 to 1: where the shape's edge is. Default 0.5. */
  threshold?: number
  /** How closely the outline follows the pixels, in pixels of the traced picture. Default 0.6. */
  tolerance?: number
}

/** Pictures larger than this are traced at this size (longest side), which is plenty for an outline. */
const TRACE_SIZE = 640

export async function loadPicture(path: string): Promise<ImageData> {
  const api = window.sxpaint
  if (!api) throw new Error('Tracing a picture needs the sxpaint desktop app.')
  const file = await api.readFile(path)
  if (!file) throw new Error(`Couldn't read ${path}. Check that the picture exists.`)
  let bmp: ImageBitmap
  try {
    bmp = await createImageBitmap(new Blob([toArrayBuffer(file.data)]))
  } catch {
    throw new Error(`${file.name} isn't a picture sxpaint can open (PNG, JPEG, WebP, GIF or BMP).`)
  }
  const k = Math.min(1, TRACE_SIZE / Math.max(bmp.width, bmp.height))
  const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k))
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(bmp, 0, 0, w, h)
  bmp.close()
  return ctx.getImageData(0, 0, w, h)
}

/** Outlines of a picture's shapes, by marching squares, in the picture's pixels (y down). */
export function traceParts(img: ImageData, opts: TraceOptions = {}): OutlineResult {
  const { width: w, height: h, data } = img
  let channel = opts.channel
  if (!channel) {
    let clear = 0
    for (let i = 3; i < data.length; i += 4) if (data[i] < 250) clear++
    channel = clear > w * h * 0.01 ? 'alpha' : 'dark'
  }
  const t = Math.max(0.01, Math.min(0.99, opts.threshold ?? 0.5))
  // Samples on a grid one larger all round, zero outside, so every outline closes.
  const W = w + 2, H = h + 2
  const f = new Float32Array(W * H)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const a = data[i + 3] / 255
      const lum = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255
      const v = channel === 'alpha' ? a : channel === 'dark' ? (1 - lum) * a : lum * a
      f[(y + 1) * W + x + 1] = v
    }
  }
  // Each crossing sits on a grid edge: horizontal edges have even ids, vertical ones odd.
  const pointOf = new Map<number, Vec2>()
  const cross = (id: number): Vec2 => {
    let p = pointOf.get(id)
    if (p) return p
    const cell = id >> 1
    const gx = cell % W, gy = (cell / W) | 0
    const a = f[gy * W + gx]
    if (id & 1) {
      const b = f[(gy + 1) * W + gx]
      const s = (t - a) / (b - a || 1e-9)
      p = { x: gx - 0.5, y: gy - 0.5 + s }
    } else {
      const b = f[gy * W + gx + 1]
      const s = (t - a) / (b - a || 1e-9)
      p = { x: gx - 0.5 + s, y: gy - 0.5 }
    }
    pointOf.set(id, p)
    return p
  }
  const links = new Map<number, number[]>()
  const link = (a: number, b: number): void => {
    const la = links.get(a)
    if (la) la.push(b)
    else links.set(a, [b])
    const lb = links.get(b)
    if (lb) lb.push(a)
    else links.set(b, [a])
  }
  for (let y = 0; y < H - 1; y++) {
    for (let x = 0; x < W - 1; x++) {
      const tl = f[y * W + x] > t ? 1 : 0, tr = f[y * W + x + 1] > t ? 1 : 0
      const br = f[(y + 1) * W + x + 1] > t ? 1 : 0, bl = f[(y + 1) * W + x] > t ? 1 : 0
      const c = tl * 8 + tr * 4 + br * 2 + bl
      if (c === 0 || c === 15) continue
      const top = 2 * (y * W + x), bottom = 2 * ((y + 1) * W + x), left = 2 * (y * W + x) + 1, right = 2 * (y * W + x + 1) + 1
      switch (c) {
        case 1: case 14: link(left, bottom); break
        case 2: case 13: link(bottom, right); break
        case 3: case 12: link(left, right); break
        case 4: case 11: link(top, right); break
        case 6: case 9: link(top, bottom); break
        case 7: case 8: link(left, top); break
        case 5: case 10: {
          // A saddle: the centre decides whether the two corners join.
          const mid = (f[y * W + x] + f[y * W + x + 1] + f[(y + 1) * W + x + 1] + f[(y + 1) * W + x]) / 4 > t
          if ((c === 5) === mid) {
            link(left, top)
            link(bottom, right)
          } else {
            link(left, bottom)
            link(top, right)
          }
          break
        }
      }
    }
  }
  // Walk the links into closed loops.
  const used = new Set<number>()
  const loops: Vec2[][] = []
  for (const start of links.keys()) {
    if (used.has(start)) continue
    const loop: Vec2[] = []
    let prev = -1, cur = start
    while (!used.has(cur)) {
      used.add(cur)
      loop.push(cross(cur))
      const next = (links.get(cur) ?? []).find((n) => n !== prev && !used.has(n))
      if (next === undefined) break
      prev = cur
      cur = next
    }
    if (loop.length >= 3) loops.push(simplifyLoop(loop, opts.tolerance ?? 0.6))
  }
  return { parts: nest(loops.filter((l) => l.length >= 3 && Math.abs(signedArea(l)) > 4)), skipped: [] }
}

function distToSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x, dy = b.y - a.y
  const l = dx * dx + dy * dy
  const s = l ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l)) : 0
  return Math.hypot(p.x - a.x - s * dx, p.y - a.y - s * dy)
}

function simplifyLine(pts: Vec2[], eps: number): Vec2[] {
  if (pts.length < 3) return pts
  let best = 0, at = 0
  for (let i = 1; i < pts.length - 1; i++) {
    const d = distToSegment(pts[i], pts[0], pts[pts.length - 1])
    if (d > best) {
      best = d
      at = i
    }
  }
  if (best <= eps) return [pts[0], pts[pts.length - 1]]
  return [...simplifyLine(pts.slice(0, at + 1), eps).slice(0, -1), ...simplifyLine(pts.slice(at), eps)]
}

function simplifyLoop(loop: Vec2[], eps: number): Vec2[] {
  // Split at the point furthest from the first, so both halves are open lines.
  let far = 0, best = -1
  for (let i = 1; i < loop.length; i++) {
    const d = Math.hypot(loop[i].x - loop[0].x, loop[i].y - loop[0].y)
    if (d > best) {
      best = d
      far = i
    }
  }
  const a = simplifyLine(loop.slice(0, far + 1), eps)
  const b = simplifyLine([...loop.slice(far), loop[0]], eps)
  return [...a.slice(0, -1), ...b.slice(0, -1)]
}

function inside(p: Vec2, poly: Vec2[]): boolean {
  let hit = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j]
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) hit = !hit
  }
  return hit
}

/** Loops sorted into shapes: a loop inside an odd number of others is a hole of the smallest one around it. */
function nest(loops: Vec2[][]): OutlinePart[] {
  const order = loops.map((l, i) => ({ l, i, area: Math.abs(signedArea(l)) })).sort((a, b) => b.area - a.area)
  const parent = new Map<number, number>()
  const depth = new Map<number, number>()
  for (let k = 0; k < order.length; k++) {
    const { l, i } = order[k]
    let p = -1
    // The smallest loop that holds this one is the last bigger one that does.
    for (let j = k - 1; j >= 0; j--) {
      if (inside(l[0], order[j].l)) {
        p = order[j].i
        break
      }
    }
    parent.set(i, p)
    depth.set(i, p < 0 ? 0 : depth.get(p)! + 1)
  }
  const parts = new Map<number, OutlinePart>()
  for (const { l, i } of order) if (depth.get(i)! % 2 === 0) parts.set(i, { points: l, holes: [] })
  for (const { l, i } of order) {
    if (depth.get(i)! % 2 === 1) parts.get(parent.get(i)!)?.holes.push(l)
  }
  return [...parts.values()]
}

// ── Placing ────────────────────────────────────────────────────────────────

/** Parts scaled so the larger side of all of them is `size`, centred on `center`. */
export function fitParts(parts: OutlinePart[], center: Vec2, size: number): OutlinePart[] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const p of parts) {
    for (const q of p.points) {
      x0 = Math.min(x0, q.x)
      y0 = Math.min(y0, q.y)
      x1 = Math.max(x1, q.x)
      y1 = Math.max(y1, q.y)
    }
  }
  const k = size / Math.max(1e-6, x1 - x0, y1 - y0)
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2
  const map = (q: Vec2): Vec2 => ({ x: center.x + (q.x - cx) * k, y: center.y + (q.y - cy) * k })
  return parts.map((p) => ({ ...p, points: p.points.map(map), holes: p.holes.map((h) => h.map(map)) }))
}
