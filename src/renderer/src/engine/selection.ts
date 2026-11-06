import { createCanvas, ctx2d, type Point, type Rect } from './geom'

export type SelectionOp = 'replace' | 'add' | 'subtract' | 'intersect'

/**
 * A pixel selection. `mask` is a document-sized canvas whose alpha channel is
 * the selection strength; `outline` is the marching-ants path in doc space.
 */
export class Selection {
  readonly mask: HTMLCanvasElement
  bounds: Rect
  outline: Path2D

  private constructor(mask: HTMLCanvasElement, bounds: Rect, outline: Path2D) {
    this.mask = mask
    this.bounds = bounds
    this.outline = outline
  }

  get width(): number {
    return this.mask.width
  }

  get height(): number {
    return this.mask.height
  }

  static rect(w: number, h: number, r: Rect): Selection | null {
    const x0 = Math.max(0, Math.round(r.x)), y0 = Math.max(0, Math.round(r.y))
    const x1 = Math.min(w, Math.round(r.x + r.w)), y1 = Math.min(h, Math.round(r.y + r.h))
    if (x1 - x0 < 1 || y1 - y0 < 1) return null
    const mask = createCanvas(w, h)
    const ctx = ctx2d(mask)
    ctx.fillStyle = '#fff'
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0)
    const outline = new Path2D()
    outline.rect(x0, y0, x1 - x0, y1 - y0)
    return new Selection(mask, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, outline)
  }

  static polygon(w: number, h: number, points: Point[]): Selection | null {
    if (points.length < 3) return null
    const mask = createCanvas(w, h)
    const ctx = ctx2d(mask)
    const path = new Path2D()
    path.moveTo(points[0].x, points[0].y)
    for (let i = 1; i < points.length; i++) path.lineTo(points[i].x, points[i].y)
    path.closePath()
    ctx.fillStyle = '#fff'
    ctx.fill(path)
    return Selection.fromMask(mask)
  }

  /** Builds a selection from any mask canvas (takes ownership). */
  static fromMask(mask: HTMLCanvasElement): Selection | null {
    const { bounds, outline } = traceMask(mask)
    if (!bounds) return null
    return new Selection(mask, bounds, outline)
  }

  static all(w: number, h: number): Selection {
    return Selection.rect(w, h, { x: 0, y: 0, w, h })!
  }

  combine(other: Selection, op: SelectionOp): Selection | null {
    if (op === 'replace') return other
    const mask = createCanvas(this.width, this.height)
    const ctx = ctx2d(mask)
    ctx.drawImage(this.mask, 0, 0)
    ctx.globalCompositeOperation =
      op === 'add' ? 'source-over' : op === 'subtract' ? 'destination-out' : 'destination-in'
    ctx.drawImage(other.mask, 0, 0)
    return Selection.fromMask(mask)
  }

  invert(): Selection | null {
    const mask = createCanvas(this.width, this.height)
    const ctx = ctx2d(mask)
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, mask.width, mask.height)
    ctx.globalCompositeOperation = 'destination-out'
    ctx.drawImage(this.mask, 0, 0)
    return Selection.fromMask(mask)
  }

  /** Same selection moved by (dx, dy). */
  translate(dx: number, dy: number): Selection | null {
    const mask = createCanvas(this.width, this.height)
    ctx2d(mask).drawImage(this.mask, Math.round(dx), Math.round(dy))
    return Selection.fromMask(mask)
  }

  contains(p: Point): boolean {
    const x = Math.floor(p.x), y = Math.floor(p.y)
    const b = this.bounds
    if (x < b.x || y < b.y || x >= b.x + b.w || y >= b.y + b.h) return false
    return ctx2d(this.mask, true).getImageData(x, y, 1, 1).data[3] > 127
  }
}

/** Computes the bounding box and a pixel-edge outline path of a mask. */
function traceMask(mask: HTMLCanvasElement): { bounds: Rect | null; outline: Path2D } {
  const w = mask.width, h = mask.height
  const data = ctx2d(mask, true).getImageData(0, 0, w, h).data
  const on = new Uint8Array(w * h)
  let x0 = w, y0 = h, x1 = -1, y1 = -1
  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) {
      if (data[(row + x) * 4 + 3] > 127) {
        on[row + x] = 1
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
    }
  }
  const outline = new Path2D()
  if (x1 < 0) return { bounds: null, outline }

  // Horizontal edges: between row y-1 and y, merged into runs.
  for (let y = y0; y <= y1 + 1; y++) {
    let start = -1
    for (let x = x0; x <= x1 + 1; x++) {
      const a = y > 0 && x <= x1 ? on[(y - 1) * w + x] : 0
      const b = y < h && x <= x1 ? on[y * w + x] : 0
      const edge = a !== b
      if (edge && start < 0) start = x
      else if (!edge && start >= 0) {
        outline.moveTo(start, y)
        outline.lineTo(x, y)
        start = -1
      }
    }
  }
  // Vertical edges: between column x-1 and x.
  for (let x = x0; x <= x1 + 1; x++) {
    let start = -1
    for (let y = y0; y <= y1 + 1; y++) {
      const a = x > 0 && y <= y1 ? on[y * w + x - 1] : 0
      const b = x < w && y <= y1 ? on[y * w + x] : 0
      const edge = a !== b
      if (edge && start < 0) start = y
      else if (!edge && start >= 0) {
        outline.moveTo(x, start)
        outline.lineTo(x, y)
        start = -1
      }
    }
  }
  return { bounds: { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }, outline }
}
