import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { LucideProps } from 'lucide-react'
import { editor } from '../editor'
import type { Point } from '../geom'
import { handlePositions, RESIZE_HANDLES, boxCorners, type Box } from '../transform'

const cursorCache = new Map<string, string>()

/**
 * A CSS cursor drawn from a lucide icon, outlined so it reads on any color.
 * `hot` is the hotspot in the icon's 24px grid.
 */
export function iconCursor(name: string, Icon: ComponentType<LucideProps>, hot: Point, fallback = 'crosshair'): string {
  const hit = cursorCache.get(name)
  if (hit) return hit
  const outline = renderToStaticMarkup(createElement(Icon, { size: 24, color: '#000', strokeWidth: 4.5 }))
  const inner = renderToStaticMarkup(createElement(Icon, { size: 24, color: '#fff', strokeWidth: 2 }))
  const strip = (svg: string): string => svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="-1 -1 26 26" fill="none" stroke-linecap="round" stroke-linejoin="round"><g stroke="#000" stroke-width="4.5">${strip(outline)}</g><g stroke="#fff" stroke-width="2">${strip(inner)}</g></svg>`
  const css = `url("data:image/svg+xml;base64,${btoa(svg)}") ${hot.x + 1} ${hot.y + 1}, ${fallback}`
  cursorCache.set(name, css)
  return css
}

/** Handle hit tolerance in doc units for the current zoom. */
export const handleTolerance = (): number => 7 / editor.view.zoom

/** Distance from the box edge to the rotate handle, in doc units. */
export const rotateOffset = (): number => 26 / editor.view.zoom

/** Draws a transform box with its handles in stage (screen) space. */
export function drawBoxHandles(ctx: CanvasRenderingContext2D, box: Box, opts: { rotate?: boolean; resize?: boolean; dashed?: boolean } = {}): void {
  const { rotate = true, resize = true, dashed = true } = opts
  const toS = (p: Point): Point => editor.docToScreen(p.x, p.y)
  const corners = boxCorners(box).map(toS)
  ctx.save()
  ctx.lineWidth = 1
  ctx.strokeStyle = 'rgba(0,0,0,0.65)'
  ctx.beginPath()
  corners.forEach((p, i) => (i ? ctx.lineTo(p.x + 0.5, p.y + 0.5) : ctx.moveTo(p.x + 0.5, p.y + 0.5)))
  ctx.closePath()
  ctx.stroke()
  ctx.strokeStyle = '#fff'
  if (dashed) {
    ctx.setLineDash([4, 4])
    ctx.lineDashOffset = -editor.antsOffset
  }
  ctx.stroke()
  ctx.setLineDash([])

  const hs = handlePositions(box, rotateOffset())
  if (rotate) {
    const top = toS(hs.n), rot = toS(hs.rotate)
    ctx.strokeStyle = 'rgba(255,255,255,0.85)'
    ctx.beginPath()
    ctx.moveTo(top.x, top.y)
    ctx.lineTo(rot.x, rot.y)
    ctx.stroke()
    drawHandle(ctx, rot, 'round')
  }
  if (resize) for (const h of RESIZE_HANDLES) drawHandle(ctx, toS(hs[h]), 'square')
  ctx.restore()
}

export function drawHandle(ctx: CanvasRenderingContext2D, p: Point, shape: 'square' | 'round' | 'diamond', active = false): void {
  const r = shape === 'round' ? 5 : 4.5
  ctx.save()
  ctx.fillStyle = active ? editor.theme.guide : editor.theme.handleFill
  ctx.strokeStyle = editor.theme.handleStroke
  ctx.lineWidth = 1.25
  ctx.shadowColor = 'rgba(0,0,0,0.3)'
  ctx.shadowBlur = 3
  ctx.beginPath()
  if (shape === 'round') ctx.arc(p.x, p.y, r, 0, Math.PI * 2)
  else if (shape === 'diamond') {
    ctx.moveTo(p.x, p.y - r - 1)
    ctx.lineTo(p.x + r + 1, p.y)
    ctx.lineTo(p.x, p.y + r + 1)
    ctx.lineTo(p.x - r - 1, p.y)
    ctx.closePath()
  } else ctx.rect(Math.round(p.x - r) + 0.5, Math.round(p.y - r) + 0.5, r * 2, r * 2)
  ctx.fill()
  ctx.shadowBlur = 0
  ctx.stroke()
  ctx.restore()
}

/** Dashed rubber-band rectangle in screen space for a doc-space rect. */
export function drawMarquee(ctx: CanvasRenderingContext2D, a: Point, b: Point): void {
  const p = editor.docToScreen(Math.min(a.x, b.x), Math.min(a.y, b.y))
  const q = editor.docToScreen(Math.max(a.x, b.x), Math.max(a.y, b.y))
  ctx.save()
  ctx.lineWidth = 1
  ctx.strokeStyle = '#000'
  ctx.strokeRect(Math.round(p.x) + 0.5, Math.round(p.y) + 0.5, Math.round(q.x - p.x), Math.round(q.y - p.y))
  ctx.strokeStyle = '#fff'
  ctx.setLineDash([4, 4])
  ctx.lineDashOffset = -editor.antsOffset
  ctx.strokeRect(Math.round(p.x) + 0.5, Math.round(p.y) + 0.5, Math.round(q.x - p.x), Math.round(q.y - p.y))
  ctx.restore()
}

/** Draws an open/closed polyline (doc space) as a dashed guide in screen space. */
export function drawGuidePath(ctx: CanvasRenderingContext2D, pts: Point[], closed = false): void {
  if (pts.length < 2) return
  ctx.save()
  ctx.lineWidth = 1
  ctx.beginPath()
  pts.forEach((pt, i) => {
    const s = editor.docToScreen(pt.x, pt.y)
    if (i) ctx.lineTo(s.x, s.y)
    else ctx.moveTo(s.x, s.y)
  })
  if (closed) ctx.closePath()
  ctx.strokeStyle = '#000'
  ctx.stroke()
  ctx.strokeStyle = '#fff'
  ctx.setLineDash([4, 4])
  ctx.lineDashOffset = -editor.antsOffset
  ctx.stroke()
  ctx.restore()
}
