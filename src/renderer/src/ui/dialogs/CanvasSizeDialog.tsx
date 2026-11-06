import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDown, ArrowDownLeft, ArrowDownRight, ArrowLeft, ArrowRight, ArrowUp, ArrowUpLeft, ArrowUpRight
} from 'lucide-react'
import { Dialog, Segmented, Toggle } from '../kit'
import { editor } from '../../engine/editor'
import { toCss } from '../../engine/color'
import { useUi } from '../../state/store'
import '../../styles/filters.css'

const MAX_SIDE = 16384
const ROWS = ['top', 'middle', 'bottom']
const COLS = ['left', 'center', 'right']

// Arrows point away from the anchor: the direction the canvas grows.
const ARROWS: Record<string, typeof ArrowUp> = {
  '-1,-1': ArrowUpLeft, '0,-1': ArrowUp, '1,-1': ArrowUpRight,
  '-1,0': ArrowLeft, '1,0': ArrowRight,
  '-1,1': ArrowDownLeft, '0,1': ArrowDown, '1,1': ArrowDownRight
}

export function CanvasSizeDialog({ onClose }: { onClose: () => void }): ReactNode {
  const W = editor.width, H = editor.height
  const secondary = useUi((s) => s.secondary)
  const [width, setWidth] = useState(String(W))
  const [height, setHeight] = useState(String(H))
  const [keep, setKeep] = useState(false)
  const [anchor, setAnchor] = useState({ col: 1, row: 1 })
  const [fill, setFill] = useState<'transparent' | 'secondary'>('transparent')
  const first = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const id = requestAnimationFrame(() => first.current?.select())
    return () => cancelAnimationFrame(id)
  }, [])

  const w = Math.round(parseFloat(width))
  const h = Math.round(parseFloat(height))

  const changeWidth = (s: string): void => {
    setWidth(s)
    const v = parseFloat(s)
    if (keep && Number.isFinite(v)) setHeight(String(Math.round((v * H) / W)))
  }
  const changeHeight = (s: string): void => {
    setHeight(s)
    const v = parseFloat(s)
    if (keep && Number.isFinite(v)) setWidth(String(Math.round((v * W) / H)))
  }

  let error: string | null = null
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) error = 'Width and height must be at least 1 pixel.'
  else if (w > MAX_SIDE || h > MAX_SIDE) error = `Width and height can be at most ${MAX_SIDE.toLocaleString()} pixels.`
  const changed = w !== W || h !== H

  const submit = (e?: React.FormEvent): void => {
    e?.preventDefault()
    if (error || !changed) return
    editor.resizeCanvas(w, h, { x: anchor.col / 2, y: anchor.row / 2 }, fill === 'secondary' ? secondary : null, 'Resize canvas')
    onClose()
  }

  return (
    <Dialog
      title="Canvas size"
      lede={`Adds or trims space around the image without scaling it. It’s ${W} × ${H} px now.`}
      onClose={onClose}
      footerNote={error && <span className="dialog-error">{error}</span>}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="canvas-size-form" className="btn btn--primary" disabled={!!error || !changed}>
            Resize canvas
          </button>
        </>
      }
    >
      <form id="canvas-size-form" onSubmit={submit} className="filter-params">
        <div className="canvas-size">
          <div className="canvas-size__fields">
            <label className="field">
              <span className="field__label">Width</span>
              <span className="field__row">
                <input
                  ref={first}
                  className="input"
                  type="number"
                  min={1}
                  max={MAX_SIDE}
                  value={width}
                  onChange={(e) => changeWidth(e.target.value)}
                  onFocus={(e) => e.target.select()}
                />
                <span className="field__unit">px</span>
              </span>
            </label>
            <label className="field">
              <span className="field__label">Height</span>
              <span className="field__row">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={MAX_SIDE}
                  value={height}
                  onChange={(e) => changeHeight(e.target.value)}
                  onFocus={(e) => e.target.select()}
                />
                <span className="field__unit">px</span>
              </span>
            </label>
            <Toggle label="Keep aspect ratio" checked={keep} onChange={setKeep} />
          </div>
          <div className="field">
            <span className="field__label" id="anchor-label">
              Anchor
            </span>
            <div className="anchor-grid" role="group" aria-labelledby="anchor-label">
              {ROWS.map((rowName, row) =>
                COLS.map((colName, col) => {
                  const dx = col - anchor.col, dy = row - anchor.row
                  const Arrow = ARROWS[`${dx},${dy}`]
                  const pressed = dx === 0 && dy === 0
                  const name = row === 1 && col === 1 ? 'center' : `${rowName} ${colName}`.replace('middle ', '').replace(' center', '')
                  return (
                    <button
                      key={`${row}-${col}`}
                      type="button"
                      aria-pressed={pressed}
                      aria-label={`Anchor ${name}`}
                      onClick={() => setAnchor({ col, row })}
                    >
                      {pressed ? <span className="anchor-grid__dot" /> : Arrow ? <Arrow size={13} /> : null}
                    </button>
                  )
                })
              )}
            </div>
          </div>
        </div>
        <div className="field">
          <span className="field__label">New area</span>
          <Segmented<'transparent' | 'secondary'>
            ariaLabel="Fill new area with"
            value={fill}
            onChange={setFill}
            options={[
              { value: 'transparent', label: 'Transparent' },
              {
                value: 'secondary',
                label: 'Secondary color',
                icon: <span className="swatch-dot" style={{ background: toCss(secondary) }} />
              }
            ]}
          />
        </div>
      </form>
    </Dialog>
  )
}
