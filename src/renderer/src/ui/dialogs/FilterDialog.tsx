import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Dialog, Slider, Toggle } from '../kit'
import { applyFilter, clearPreview, defaultParams, getFilter, previewFilter, type FilterParams } from '../../engine/filters'
import '../../styles/filters.css'

export function FilterDialog({ onClose, filter }: { onClose: () => void; filter: string }): ReactNode {
  const def = getFilter(filter)
  const [values, setValues] = useState<FilterParams>(() => (def ? defaultParams(def) : {}))
  const [preview, setPreview] = useState(true)
  const applied = useRef(false)

  useEffect(() => {
    if (!def) return
    if (preview) previewFilter(def.id, values)
    else clearPreview()
  }, [def, values, preview])

  // Leaving without applying puts the layer back as it was.
  useEffect(
    () => () => {
      if (!applied.current) clearPreview()
    },
    []
  )

  if (!def) {
    return (
      <Dialog title="Filter not found" onClose={onClose} footer={<button className="btn btn--primary" onClick={onClose}>Close</button>}>
        <p>There is no filter called “{filter}”.</p>
      </Dialog>
    )
  }

  const apply = (): void => {
    applied.current = true
    applyFilter(def.id, values)
    onClose()
  }

  const isDefault = def.params.every((p) => values[p.key] === p.default)

  return (
    <Dialog
      title={def.label}
      lede={def.description}
      onClose={onClose}
      footerNote={<Toggle label="Preview" checked={preview} onChange={setPreview} />}
      footer={
        <>
          <button type="button" className="btn btn--ghost" disabled={isDefault} onClick={() => setValues(defaultParams(def))}>
            Reset
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" onClick={apply}>
            Apply
          </button>
        </>
      }
    >
      <div
        className="filter-params"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !(e.target instanceof HTMLInputElement && e.target.type !== 'checkbox')) {
            e.preventDefault()
            apply()
          }
        }}
      >
        {def.params.map((p) =>
          p.toggle ? (
            <Toggle
              key={p.key}
              label={p.label}
              checked={values[p.key] >= 0.5}
              onChange={(v) => setValues((s) => ({ ...s, [p.key]: v ? 1 : 0 }))}
            />
          ) : (
            <Slider
              key={p.key}
              block
              label={p.label}
              value={values[p.key]}
              min={p.min}
              max={p.max}
              step={p.step}
              scale={p.scale}
              unit={p.unit}
              onChange={(v) => setValues((s) => ({ ...s, [p.key]: v }))}
            />
          )
        )}
      </div>
    </Dialog>
  )
}
