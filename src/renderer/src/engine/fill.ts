import { toCss, type RGBA } from './color'
import { createCanvas, ctx2d, type Rect } from './geom'

export interface FloodResult {
  /** Document-sized canvas; opaque white where the fill applies. */
  mask: HTMLCanvasElement
  bounds: Rect
}

/**
 * Scanline flood fill. `tolerance` is 0-100 (percent of channel range).
 * With `contiguous` off, every matching pixel in the image is selected.
 */
export function floodRegion(
  source: HTMLCanvasElement,
  x: number,
  y: number,
  tolerance: number,
  contiguous = true
): FloodResult | null {
  const w = source.width, h = source.height
  const sx = Math.floor(x), sy = Math.floor(y)
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return null
  const data = ctx2d(source, true).getImageData(0, 0, w, h).data
  const tol = Math.round((Math.max(0, Math.min(100, tolerance)) / 100) * 255)
  const i0 = (sy * w + sx) * 4
  const tr = data[i0], tg = data[i0 + 1], tb = data[i0 + 2], ta = data[i0 + 3]

  const match = (i: number): boolean => {
    const a = data[i + 3]
    // Fully transparent pixels match each other regardless of stored RGB.
    if (ta === 0 && a === 0) return true
    return (
      Math.abs(data[i] - tr) <= tol &&
      Math.abs(data[i + 1] - tg) <= tol &&
      Math.abs(data[i + 2] - tb) <= tol &&
      Math.abs(a - ta) <= tol
    )
  }

  const filled = new Uint8Array(w * h)
  let x0 = w, y0 = h, x1 = -1, y1 = -1
  const mark = (px: number, py: number): void => {
    filled[py * w + px] = 1
    if (px < x0) x0 = px
    if (px > x1) x1 = px
    if (py < y0) y0 = py
    if (py > y1) y1 = py
  }

  if (!contiguous) {
    for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) if (match((py * w + px) * 4)) mark(px, py)
  } else {
    const stack: number[] = [sx, sy]
    while (stack.length) {
      const py = stack.pop()!, px0 = stack.pop()!
      let lx = px0
      while (lx >= 0 && !filled[py * w + lx] && match((py * w + lx) * 4)) lx--
      lx++
      let rx = px0
      while (rx < w && !filled[py * w + rx] && match((py * w + rx) * 4)) rx++
      rx--
      if (rx < lx) continue
      for (let px = lx; px <= rx; px++) mark(px, py)
      for (const ny of [py - 1, py + 1]) {
        if (ny < 0 || ny >= h) continue
        let inRun = false
        for (let px = lx; px <= rx; px++) {
          const ok = !filled[ny * w + px] && match((ny * w + px) * 4)
          if (ok && !inRun) {
            stack.push(px, ny)
            inRun = true
          } else if (!ok) inRun = false
        }
      }
    }
  }
  if (x1 < 0) return null

  const mask = createCanvas(w, h)
  const mctx = ctx2d(mask)
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1
  const img = mctx.createImageData(bw, bh)
  for (let py = 0; py < bh; py++) {
    for (let px = 0; px < bw; px++) {
      if (filled[(py + y0) * w + px + x0]) {
        const o = (py * bw + px) * 4
        img.data[o] = img.data[o + 1] = img.data[o + 2] = img.data[o + 3] = 255
      }
    }
  }
  mctx.putImageData(img, x0, y0)
  return { mask, bounds: { x: x0, y: y0, w: bw, h: bh } }
}

/** Paints `color` through a flood mask onto `ctx`. */
export function paintMask(ctx: CanvasRenderingContext2D, region: FloodResult, color: RGBA): void {
  const { bounds: b } = region
  const piece = createCanvas(b.w, b.h)
  const p = ctx2d(piece)
  p.fillStyle = toCss(color)
  p.fillRect(0, 0, b.w, b.h)
  p.globalCompositeOperation = 'destination-in'
  p.drawImage(region.mask, -b.x, -b.y)
  if (color.a >= 1) {
    // Replace pixels outright so fills over semi-transparent areas are solid.
    ctx.save()
    ctx.globalCompositeOperation = 'destination-out'
    ctx.drawImage(region.mask, 0, 0)
    ctx.restore()
  }
  ctx.drawImage(piece, b.x, b.y)
}
