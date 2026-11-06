import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Dialog, Slider, Toggle } from '../kit'
import { editor } from '../../engine/editor'
import { clearPreview, previewRemoveBackground, removeBackground } from '../../engine/filters'
import '../../styles/filters.css'

const DEFAULTS = { tolerance: 30, feather: 1 }

export function RemoveBgDialog({ onClose }: { onClose: () => void }): ReactNode {
  const [tolerance, setTolerance] = useState(DEFAULTS.tolerance)
  const [feather, setFeather] = useState(DEFAULTS.feather)
  const [preview, setPreview] = useState(true)
  const applied = useRef(false)
  const hasSelection = !!editor.selection

  useEffect(() => {
    if (preview) previewRemoveBackground(tolerance, feather)
    else clearPreview()
  }, [tolerance, feather, preview])

  useEffect(
    () => () => {
      if (!applied.current) clearPreview()
    },
    []
  )

  const apply = (): void => {
    applied.current = true
    removeBackground(tolerance, feather)
    onClose()
  }

  return (
    <Dialog
      title="Remove background"
      lede={
        hasSelection
          ? 'Clears the area connected to the edges of your selection. Works best on plain or evenly lit backgrounds.'
          : 'Clears the area connected to the edges of the image. Works best on plain or evenly lit backgrounds.'
      }
      onClose={onClose}
      footerNote={<Toggle label="Preview" checked={preview} onChange={setPreview} />}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" onClick={apply}>
            Remove background
          </button>
        </>
      }
    >
      <div className="filter-params">
        <Slider
          block
          label="Tolerance"
          value={tolerance}
          min={0}
          max={100}
          step={1}
          unit="%"
          onChange={setTolerance}
        />
        <Slider block label="Edge softness" value={feather} min={0} max={20} step={0.5} unit=" px" onChange={setFeather} />
      </div>
    </Dialog>
  )
}
