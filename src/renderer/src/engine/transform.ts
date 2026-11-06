// A rotatable box with Paint-style handles, shared by the floating selection,
// editable shapes and text.

import type { Point } from './geom'

export interface Box {
  cx: number
  cy: number
  /** May be negative: a negative width means the content is mirrored. */
  w: number
  h: number
  angle: number
}

export type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'rotate' | 'move'

const SIDES: Record<Exclude<Handle, 'rotate' | 'move'>, [number, number]> = {
  nw: [-1, -1], n: [0, -1], ne: [1, -1], e: [1, 0], se: [1, 1], s: [0, 1], sw: [-1, 1], w: [-1, 0]
}

export const RESIZE_HANDLES = Object.keys(SIDES) as Exclude<Handle, 'rotate' | 'move'>[]

export function boxFromRect(x: number, y: number, w: number, h: number): Box {
  return { cx: x + w / 2, cy: y + h / 2, w, h, angle: 0 }
}

export function toLocal(b: Box, p: Point): Point {
  const cos = Math.cos(-b.angle), sin = Math.sin(-b.angle)
  const dx = p.x - b.cx, dy = p.y - b.cy
  return { x: dx * cos - dy * sin, y: dx * sin + dy * cos }
}

export function toWorld(b: Box, p: Point): Point {
  const cos = Math.cos(b.angle), sin = Math.sin(b.angle)
  return { x: b.cx + p.x * cos - p.y * sin, y: b.cy + p.x * sin + p.y * cos }
}

export function boxCorners(b: Box): Point[] {
  const hw = b.w / 2, hh = b.h / 2
  return [toWorld(b, { x: -hw, y: -hh }), toWorld(b, { x: hw, y: -hh }), toWorld(b, { x: hw, y: hh }), toWorld(b, { x: -hw, y: hh })]
}

export function boxBounds(b: Box): { x: number; y: number; w: number; h: number } {
  const c = boxCorners(b)
  const xs = c.map((p) => p.x), ys = c.map((p) => p.y)
  const x = Math.min(...xs), y = Math.min(...ys)
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

export function boxContains(b: Box, p: Point): boolean {
  const l = toLocal(b, p)
  return Math.abs(l.x) <= Math.abs(b.w) / 2 && Math.abs(l.y) <= Math.abs(b.h) / 2
}

/** Handle positions in document space. `rotateOffset` is in doc units. */
export function handlePositions(b: Box, rotateOffset: number): Record<Exclude<Handle, 'move'>, Point> {
  const out = {} as Record<Exclude<Handle, 'move'>, Point>
  for (const h of RESIZE_HANDLES) {
    const [sx, sy] = SIDES[h]
    out[h] = toWorld(b, { x: (sx * b.w) / 2, y: (sy * b.h) / 2 })
  }
  const top = -Math.abs(b.h) / 2 - rotateOffset
  out.rotate = toWorld(b, { x: 0, y: Math.sign(b.h || 1) * top })
  return out
}

/** Finds the handle under `p` (document space); `tolerance` is in doc units. */
export function hitBox(b: Box, p: Point, tolerance: number, rotateOffset: number, allowResize = true): Handle | null {
  const hs = handlePositions(b, rotateOffset)
  if (Math.hypot(hs.rotate.x - p.x, hs.rotate.y - p.y) <= tolerance * 1.3) return 'rotate'
  if (allowResize) {
    for (const h of RESIZE_HANDLES) {
      if (Math.hypot(hs[h].x - p.x, hs[h].y - p.y) <= tolerance) return h
    }
  }
  return boxContains(b, p) ? 'move' : null
}

export interface DragOptions {
  keepAspect: boolean
  fromCenter: boolean
  snapAngle: boolean
}

/** New box after dragging `handle` from `start` (doc point) to `cur`. */
export function dragBox(b: Box, handle: Handle, start: Point, cur: Point, opt: DragOptions): Box {
  if (handle === 'move') return { ...b, cx: b.cx + cur.x - start.x, cy: b.cy + cur.y - start.y }
  if (handle === 'rotate') {
    const a0 = Math.atan2(start.y - b.cy, start.x - b.cx)
    const a1 = Math.atan2(cur.y - b.cy, cur.x - b.cx)
    let angle = b.angle + a1 - a0
    if (opt.snapAngle) angle = Math.round(angle / (Math.PI / 12)) * (Math.PI / 12)
    return { ...b, angle }
  }
  const [sx, sy] = SIDES[handle]
  const lc = toLocal(b, cur)
  let L = -b.w / 2, R = b.w / 2, T = -b.h / 2, B = b.h / 2
  if (sx === 1) R = lc.x
  if (sx === -1) L = lc.x
  if (sy === 1) B = lc.y
  if (sy === -1) T = lc.y
  if (opt.fromCenter) {
    if (sx === 1) L = -R
    if (sx === -1) R = -L
    if (sy === 1) T = -B
    if (sy === -1) B = -T
  }
  let w = R - L, h = B - T
  if (opt.keepAspect && sx !== 0 && sy !== 0 && b.w !== 0 && b.h !== 0) {
    const k = Math.max(Math.abs(w / b.w), Math.abs(h / b.h))
    const nw = (Math.sign(w) || 1) * Math.abs(b.w) * k
    const nh = (Math.sign(h) || 1) * Math.abs(b.h) * k
    if (opt.fromCenter) {
      L = -nw / 2; R = nw / 2; T = -nh / 2; B = nh / 2
    } else {
      if (sx === 1) R = L + nw
      else L = R - nw
      if (sy === 1) B = T + nh
      else T = B - nh
    }
    w = R - L
    h = B - T
  }
  const center = toWorld(b, { x: (L + R) / 2, y: (T + B) / 2 })
  return { cx: center.x, cy: center.y, w, h, angle: b.angle }
}

/** CSS cursor for a handle, adjusted for the box's rotation. */
export function handleCursor(h: Handle, angle: number): string {
  if (h === 'move') return 'move'
  if (h === 'rotate') return 'grab'
  const [sx, sy] = SIDES[h]
  const deg = ((Math.atan2(sy, sx) + angle) * 180) / Math.PI
  const norm = ((Math.round(deg / 45) % 4) + 4) % 4
  return ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'][norm]
}
