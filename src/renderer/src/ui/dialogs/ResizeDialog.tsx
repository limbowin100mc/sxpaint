import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Dialog, Segmented, Toggle } from '../kit'
import { editor } from '../../engine/editor'
import '../../styles/filters.css'

type Mode = 'percent' | 'pixels'

const MAX_SIDE = 16384

function NumberField({
  label, value, unit, onChange, min, max, inputRef
}: {
  inputRef?: React.Ref<HTMLInputElement>
  label: string
  value: string
  unit: string
  onChange: (v: string) => void
  min: number
  max: number
}): ReactNode {
  return (
    <label className="field">
      <span className="field__label">{label}</span>
      <span className="field__row">
        <input
          ref={inputRef}
          className="input"
          type="number"
          inputMode="decimal"
          min={min}
          max={max}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={(e) => e.target.select()}
        />
        <span className="field__unit">{unit}</span>
      </span>
    </label>
  )
}

/** Paint's "Resize and skew". */
export function ResizeDialog({ onClose }: { onClose: () => void }): ReactNode {
  const W = editor.width, H = editor.height
  const [mode, setMode] = useState<Mode>('percent')
  const [horiz, setHoriz] = useState('100')
  const [vert, setVert] = useState('100')
  const [keep, setKeep] = useState(true)
  const [skewH, setSkewH] = useState('0')
  const [skewV, setSkewV] = useState('0')
  const first = useRef<HTMLInputElement>(null)

  // The dialog focuses its close button first; start in the width field instead.
  useEffect(() => {
    const id = requestAnimationFrame(() => first.current?.select())
    return () => cancelAnimationFrame(id)
  }, [])

  const num = (s: string): number => parseFloat(s)
  const toPixels = (v: number, side: number): number => (mode === 'percent' ? Math.round((side * v) / 100) : Math.round(v))

  const changeMode = (m: Mode): void => {
    if (m === mode) return
    const h = num(horiz), v = num(vert)
    if (m === 'pixels') {
      setHoriz(String(Number.isFinite(h) ? Math.round((W * h) / 100) : W))
      setVert(String(Number.isFinite(v) ? Math.round((H * v) / 100) : H))
    } else {
      setHoriz(String(Number.isFinite(h) ? +((h / W) * 100).toFixed(2) : 100))
      setVert(String(Number.isFinite(v) ? +((v / H) * 100).toFixed(2) : 100))
    }
    setMode(m)
  }

  const changeHoriz = (s: string): void => {
    setHoriz(s)
    const h = num(s)
    if (!keep || !Number.isFinite(h)) return
    setVert(mode === 'percent' ? s : String(Math.round((h * H) / W)))
  }

  const changeVert = (s: string): void => {
    setVert(s)
    const v = num(s)
    if (!keep || !Number.isFinite(v)) return
    setHoriz(mode === 'percent' ? s : String(Math.round((v * W) / H)))
  }

  const w = toPixels(num(horiz), W)
  const h = toPixels(num(vert), H)
  const sx = num(skewH) || 0
  const sy = num(skewV) || 0

  let error: string | null = null
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) error = 'Width and height must be at least 1 pixel.'
  else if (w > MAX_SIDE || h > MAX_SIDE) error = `Width and height can be at most ${MAX_SIDE.toLocaleString()} pixels.`
  else if (Math.abs(sx) > 89 || Math.abs(sy) > 89) error = 'Skew must be between −89° and 89°.'

  // Skewing widens the canvas so nothing is cut off (same math as the editor).
  const outW = Math.round(w + Math.abs(Math.tan((sx * Math.PI) / 180)) * h)
  const outH = Math.round(h + Math.abs(Math.tan((sy * Math.PI) / 180)) * w)
  if (!error && (outW > MAX_SIDE || outH > MAX_SIDE)) error = 'That much skew makes the image too large. Use a smaller angle.'

  const resized = w !== W || h !== H
  const skewed = sx !== 0 || sy !== 0
  const action = resized && skewed ? 'Resize and skew' : skewed ? 'Skew image' : 'Resize image'

  const submit = (e?: React.FormEvent): void => {
    e?.preventDefault()
    if (error || (!resized && !skewed)) return
    editor.resizeImage(w, h, sx, sy, action)
    onClose()
  }

  const unit = mode === 'percent' ? '%' : 'px'

  return (
    <Dialog
      title="Resize and skew"
      lede={`Scales the whole image. It’s ${W} × ${H} px now.`}
      onClose={onClose}
      footerNote={error && <span className="dialog-error">{error}</span>}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="resize-form" className="btn btn--primary" disabled={!!error || (!resized && !skewed)}>
            {action}
          </button>
        </>
      }
    >
      <form id="resize-form" onSubmit={submit} className="filter-params">
        <fieldset className="dialog-fieldset">
          <legend>Resize</legend>
          <Segmented<Mode>
            ariaLabel="Resize by"
            value={mode}
            onChange={changeMode}
            options={[
              { value: 'percent', label: 'Percentage' },
              { value: 'pixels', label: 'Pixels' }
            ]}
          />
          <div className="form-grid">
            <NumberField inputRef={first} label="Width" value={horiz} unit={unit} onChange={changeHoriz} min={1} max={mode === 'percent' ? 1000 : MAX_SIDE} />
            <NumberField label="Height" value={vert} unit={unit} onChange={changeVert} min={1} max={mode === 'percent' ? 1000 : MAX_SIDE} />
          </div>
          <Toggle label="Keep aspect ratio" checked={keep} onChange={setKeep} />
        </fieldset>
        <fieldset className="dialog-fieldset">
          <legend>Skew</legend>
          <div className="form-grid">
            <NumberField label="Horizontal" value={skewH} unit="°" onChange={setSkewH} min={-89} max={89} />
            <NumberField label="Vertical" value={skewV} unit="°" onChange={setSkewV} min={-89} max={89} />
          </div>
        </fieldset>
        {!error && (
          <div className="size-readout">
            <span>New size</span>
            <strong>
              {outW} × {outH} px
            </strong>
          </div>
        )}
      </form>
    </Dialog>
  )
}
