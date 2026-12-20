import type { ReactNode } from 'react'
import { editor } from '../engine/editor'
import { useEditor } from '../hooks/useEditor'
import { usePhoto } from './segments'
import './photo.css'

/** Tints the segment under the pointer in the Segments panel, on the canvas. */
export function SegmentHighlight(): ReactNode {
  useEditor('view', 'doc')
  const seg = usePhoto((s) => (s.hover ? s.segments.find((x) => x.id === s.hover) : undefined))
  if (!seg) return null
  const z = editor.view.zoom
  const p = editor.docToScreen(seg.x, seg.y)
  const mask = `url(${seg.maskUrl})`
  return (
    <>
      <div className="seg-highlight" style={{ left: p.x, top: p.y, width: seg.w * z, height: seg.h * z }} aria-hidden>
        <span style={{ WebkitMaskImage: mask, maskImage: mask }} />
      </div>
      <span className="seg-highlight__label" style={{ left: p.x + (seg.w * z) / 2, top: Math.max(26, p.y) }} aria-hidden>
        {seg.label}
      </span>
    </>
  )
}
