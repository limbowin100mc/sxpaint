import type { ReactNode } from 'react'
import { BoxSelect, Clapperboard, Frame, MousePointer2 } from 'lucide-react'
import { useMotion } from '../motion'
import { toggleMotion } from '../motion/motion'
import { editor } from '../engine/editor'
import { boxBounds } from '../engine/transform'
import { useAiStatus } from '../engine/ai'
import { useEditor } from '../hooks/useEditor'
import { ui } from '../state/store'
import { tooltip } from './kit'

const ZOOM_MIN = Math.log(0.05), ZOOM_MAX = Math.log(32)

export function StatusBar(): ReactNode {
  useEditor('cursor', 'selection', 'view', 'doc', 'floating')
  const ai = useAiStatus()
  const motionOpen = useMotion((s) => s.open)
  const hover = editor.hover
  const inside = hover && hover.x >= 0 && hover.y >= 0 && hover.x < editor.width && hover.y < editor.height
  const sel = editor.floating ? boxBounds(editor.floating.box) : editor.selection?.bounds
  const zoom = editor.view.zoom

  return (
    <footer className="status">
      <div className="status__cell" {...tooltip('Cursor position', undefined, 'top')}>
        <MousePointer2 size={13} />
        <span>{inside ? `${Math.floor(hover!.x)}, ${Math.floor(hover!.y)} px` : '—'}</span>
      </div>
      <div className="status__cell" {...tooltip('Selection size', undefined, 'top')}>
        <BoxSelect size={13} />
        <span>{sel ? `${Math.round(sel.w)} × ${Math.round(sel.h)} px` : '—'}</span>
      </div>
      <div className="status__cell" {...tooltip('Canvas size', undefined, 'top')}>
        <Frame size={13} />
        <span>{`${editor.width} × ${editor.height} px`}</span>
      </div>
      <div className="status__spacer" />
      <button
        type="button"
        className="status__motion"
        aria-pressed={motionOpen}
        onClick={toggleMotion}
        {...tooltip(motionOpen ? 'Close the Motion timeline' : 'Animate: open the Motion timeline', 'Ctrl+Shift+M', 'top')}
      >
        <Clapperboard size={13} />
        Motion
      </button>
      <div className="status__zoom">
        <button type="button" className="btn btn--ghost" style={{ height: 22, padding: '0 6px' }} onClick={() => editor.fitToWindow()} {...tooltip('Fit to window', 'Ctrl+0', 'top')}>
          {Math.round(zoom * 100)}%
        </button>
        <input
          type="range"
          aria-label="Zoom"
          min={0}
          max={1000}
          value={Math.round(((Math.log(zoom) - ZOOM_MIN) / (ZOOM_MAX - ZOOM_MIN)) * 1000)}
          onChange={(e) => editor.setZoom(Math.exp(ZOOM_MIN + (Number(e.target.value) / 1000) * (ZOOM_MAX - ZOOM_MIN)))}
        />
      </div>
      <button
        type="button"
        className="status__ai"
        data-connected={ai.connected}
        onClick={() => ui().openDialog('connect-ai')}
        {...tooltip(ai.connected ? 'AI connected. Click for setup details.' : 'Connect an AI to draw from your terminal', undefined, 'top')}
      >
        <span className="status__dot" />
        {ai.connected ? `${ai.clients[0] ?? 'AI'} connected` : 'Connect an AI'}
      </button>
    </footer>
  )
}
