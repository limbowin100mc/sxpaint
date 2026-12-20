// A small animated GIF encoder: one shared palette built by median cut from
// samples of every frame, ordered dithering (so gradients don't band), LZW.

class ByteWriter {
  buf = new Uint8Array(1 << 20)
  len = 0

  private grow(n: number): void {
    if (this.len + n <= this.buf.length) return
    let size = this.buf.length * 2
    while (size < this.len + n) size *= 2
    const next = new Uint8Array(size)
    next.set(this.buf.subarray(0, this.len))
    this.buf = next
  }

  byte(b: number): void {
    this.grow(1)
    this.buf[this.len++] = b
  }

  u16(v: number): void {
    this.byte(v & 0xff)
    this.byte((v >> 8) & 0xff)
  }

  bytes(a: ArrayLike<number>): void {
    this.grow(a.length)
    this.buf.set(a, this.len)
    this.len += a.length
  }

  ascii(s: string): void {
    for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i))
  }

  result(): Uint8Array {
    return this.buf.slice(0, this.len)
  }
}

// ── Palette ───────────────────────────────────────────────────────────────

/**
 * Median cut over RGB samples (packed 0xRRGGBB). Returns up to `max` colors as
 * RGB triples.
 */
export function medianCut(samples: Uint32Array, max: number): Uint8Array {
  type Box = { lo: number; hi: number; axis: number; range: number }
  const px = samples.slice()
  const ch = (c: number, axis: number): number => (c >> (16 - axis * 8)) & 0xff
  const measure = (lo: number, hi: number): Box => {
    const mn = [255, 255, 255], mx = [0, 0, 0]
    for (let i = lo; i < hi; i++) {
      const c = px[i]
      for (let a = 0; a < 3; a++) {
        const v = ch(c, a)
        if (v < mn[a]) mn[a] = v
        if (v > mx[a]) mx[a] = v
      }
    }
    // Weigh green most, as the eye does.
    const r = [(mx[0] - mn[0]) * 1.0, (mx[1] - mn[1]) * 1.2, (mx[2] - mn[2]) * 0.8]
    const axis = r[0] >= r[1] && r[0] >= r[2] ? 0 : r[1] >= r[2] ? 1 : 2
    return { lo, hi, axis, range: r[axis] }
  }
  const boxes: Box[] = [measure(0, px.length)]
  while (boxes.length < max) {
    let best = -1, score = 0
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i]
      const s = b.range * Math.sqrt(b.hi - b.lo)
      if (b.hi - b.lo > 1 && b.range > 0 && s > score) {
        score = s
        best = i
      }
    }
    if (best < 0) break
    const b = boxes[best]
    const part = px.subarray(b.lo, b.hi)
    part.sort((x, y) => ch(x, b.axis) - ch(y, b.axis))
    const mid = b.lo + ((b.hi - b.lo) >> 1)
    boxes.splice(best, 1, measure(b.lo, mid), measure(mid, b.hi))
  }
  const out = new Uint8Array(boxes.length * 3)
  boxes.forEach((b, i) => {
    let r = 0, g = 0, bl = 0
    for (let j = b.lo; j < b.hi; j++) {
      const c = px[j]
      r += (c >> 16) & 0xff
      g += (c >> 8) & 0xff
      bl += c & 0xff
    }
    const n = Math.max(1, b.hi - b.lo)
    out[i * 3] = Math.round(r / n)
    out[i * 3 + 1] = Math.round(g / n)
    out[i * 3 + 2] = Math.round(bl / n)
  })
  return out
}

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v / 16 - 0.5) * 14)

/** Maps RGBA pixels to palette indexes. Index `transparent` marks clear pixels. */
export class PaletteMapper {
  private cache = new Int16Array(1 << 15).fill(-1)

  constructor(private palette: Uint8Array, private transparent: number | null) {}

  private nearest(r: number, g: number, b: number): number {
    const p = this.palette
    let best = 0, bd = Infinity
    for (let i = 0; i < p.length / 3; i++) {
      const dr = p[i * 3] - r, dg = p[i * 3 + 1] - g, db = p[i * 3 + 2] - b
      const d = dr * dr * 2 + dg * dg * 4 + db * db * 3
      if (d < bd) {
        bd = d
        best = i
      }
    }
    return best
  }

  map(rgba: Uint8ClampedArray, width: number, dither: boolean): Uint8Array {
    const n = rgba.length >> 2
    const out = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      const o = i << 2
      if (this.transparent !== null && rgba[o + 3] < 128) {
        out[i] = this.transparent
        continue
      }
      let r = rgba[o], g = rgba[o + 1], b = rgba[o + 2]
      if (dither) {
        const d = BAYER[((((i / width) | 0) & 3) << 2) | (i % width & 3)]
        r = Math.max(0, Math.min(255, r + d))
        g = Math.max(0, Math.min(255, g + d))
        b = Math.max(0, Math.min(255, b + d))
      }
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)
      let idx = this.cache[key]
      if (idx < 0) idx = this.cache[key] = this.nearest((r & 0xf8) | 4, (g & 0xf8) | 4, (b & 0xf8) | 4)
      out[i] = idx
    }
    return out
  }
}

// ── LZW ───────────────────────────────────────────────────────────────────

const table = new Int16Array(1 << 20)
const stamp = new Uint16Array(1 << 20)
let generation = 0

function lzw(w: ByteWriter, indices: Uint8Array, minCodeSize: number): void {
  w.byte(minCodeSize)
  const clear = 1 << minCodeSize
  const eoi = clear + 1
  let next = eoi + 1
  let size = minCodeSize + 1
  let cur = 0, shift = 0
  const block = new Uint8Array(255)
  let blen = 0
  const flushBlock = (): void => {
    if (blen === 0) return
    w.byte(blen)
    w.bytes(block.subarray(0, blen))
    blen = 0
  }
  const emit = (code: number): void => {
    cur |= code << shift
    shift += size
    while (shift >= 8) {
      block[blen++] = cur & 0xff
      if (blen === 255) flushBlock()
      cur >>>= 8
      shift -= 8
    }
  }
  const reset = (): void => {
    generation++
    if (generation > 65000) {
      stamp.fill(0)
      generation = 1
    }
  }
  reset()
  emit(clear)
  let prefix = indices[0]
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i]
    const key = (prefix << 8) | k
    if (stamp[key] === generation) {
      prefix = table[key]
      continue
    }
    emit(prefix)
    if (next === 4096) {
      emit(clear)
      next = eoi + 1
      size = minCodeSize + 1
      reset()
    } else {
      if (next >= 1 << size) size++
      table[key] = next++
      stamp[key] = generation
    }
    prefix = k
  }
  emit(prefix)
  emit(eoi)
  if (shift > 0) {
    block[blen++] = cur & 0xff
    if (blen === 255) flushBlock()
  }
  flushBlock()
  w.byte(0)
}

// ── File ──────────────────────────────────────────────────────────────────

export class GifWriter {
  private w = new ByteWriter()

  /** `palette` holds up to 256 RGB triples. */
  constructor(private width: number, private height: number, palette: Uint8Array) {
    const w = this.w
    w.ascii('GIF89a')
    w.u16(width)
    w.u16(height)
    w.byte(0xf7) // global color table, 8 bits per channel, 256 entries
    w.byte(0)
    w.byte(0)
    const table = new Uint8Array(768)
    table.set(palette.subarray(0, 768))
    w.bytes(table)
    // Loop forever.
    w.bytes([0x21, 0xff, 0x0b])
    w.ascii('NETSCAPE2.0')
    w.bytes([0x03, 0x01, 0x00, 0x00, 0x00])
  }

  /** `delay` in hundredths of a second. */
  frame(indices: Uint8Array, delay: number, transparent: number | null): void {
    const w = this.w
    w.bytes([0x21, 0xf9, 0x04, ((transparent !== null ? 2 : 1) << 2) | (transparent !== null ? 1 : 0)])
    w.u16(Math.max(2, Math.round(delay)))
    w.byte(transparent ?? 0)
    w.byte(0)
    w.byte(0x2c)
    w.u16(0)
    w.u16(0)
    w.u16(this.width)
    w.u16(this.height)
    w.byte(0)
    lzw(w, indices, 8)
  }

  finish(): Uint8Array {
    this.w.byte(0x3b)
    return this.w.result()
  }
}
