import { useRef, useState, type ReactNode } from 'react'
import { editor } from '../engine/editor'
import { ui } from '../state/store'
import { Dialog, Segmented, Select, Toggle } from '../ui/kit'
import {
  FORMATS, exportAnimation, formatSupported, outputSize, pickExportPath, writeExport, type AnimFormat
} from './export'
import * as M from './motion'

const SIZES = [
  { value: '1', label: '100%' },
  { value: '0.5', label: '50%' },
  { value: '0.25', label: '25%' }
]

export function ExportMotionDialog({ onClose }: { onClose: () => void }): ReactNode {
  const supported = FORMATS.filter((f) => formatSupported(f.id))
  const [format, setFormat] = useState<AnimFormat>(supported[0]?.id ?? 'gif')
  const [scale, setScale] = useState(format === 'gif' ? '0.5' : '1')
  const [repeat, setRepeat] = useState('1')
  const [clear, setClear] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const abort = useRef<AbortController | null>(null)
  const { duration, fps, loop } = editor.motion
  const size = outputSize(format, Number(scale))
  const animated = editor.layers.some((l) => l.motion)
  const video = format !== 'gif'
  const seconds = duration * (video ? Number(repeat) : 1)
  const note = FORMATS.find((f) => f.id === format)?.note

  const run = async (): Promise<void> => {
    const path = await pickExportPath(format)
    if (!path) return
    M.pause()
    const ctrl = new AbortController()
    abort.current = ctrl
    setProgress(0)
    try {
      const bytes = await exportAnimation({
        format,
        scale: Number(scale),
        repeat: video ? Number(repeat) : 1,
        background: format === 'gif' && clear ? null : '#ffffff',
        onProgress: setProgress,
        signal: ctrl.signal
      })
      const name = await writeExport(path, bytes)
      ui().toast(`Exported ${name}`)
      onClose()
    } catch (err) {
      if ((err as Error).name === 'AbortError') ui().toast('Export cancelled.')
      else ui().toast(`Couldn't export. ${(err as Error).message}`, 'error')
      setProgress(null)
    } finally {
      abort.current = null
    }
  }

  const busy = progress !== null
  const close = (): void => {
    abort.current?.abort()
    onClose()
  }

  return (
    <Dialog
      title="Export animation"
      lede={`${duration.toFixed(2)} s at ${fps} fps, ${loop ? 'looping' : 'playing once'}.`}
      onClose={close}
      footerNote={busy ? `${Math.round((progress ?? 0) * 100)}%` : video ? `Records in real time: about ${Math.ceil(seconds)} s.` : undefined}
      footer={
        <>
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={busy || !animated} onClick={() => void run()}>
            {busy ? 'Exporting…' : 'Export…'}
          </button>
        </>
      }
    >
      {!animated && <p className="mo-dialog__warn">Nothing on the canvas is animated yet. Add a loop or keyframes to a layer first.</p>}
      <div className="field">
        <span className="field__label">Format</span>
        <Segmented<AnimFormat>
          ariaLabel="Format"
          value={format}
          options={supported.map((f) => ({ value: f.id, label: f.label }))}
          onChange={(f) => {
            setFormat(f)
            if (f === 'gif' && scale === '1' && editor.width * editor.height > 640 * 480) setScale('0.5')
          }}
        />
        {note && <span className="mo-dialog__note">{note}</span>}
      </div>
      <div className="form-grid">
        <div className="field">
          <span className="field__label">Size</span>
          <Segmented ariaLabel="Size" value={scale} options={SIZES} onChange={setScale} />
          <span className="mo-dialog__note num">{size.w} × {size.h} px</span>
        </div>
        {video ? (
          <div className="field">
            <span className="field__label">Plays</span>
            <Select
              label="How many times the animation plays"
              value={repeat}
              options={['1', '2', '3', '5', '10'].map((n) => ({ value: n, label: n === '1' ? 'Once' : `${n} times` }))}
              onChange={setRepeat}
            />
            <span className="mo-dialog__note">{`${seconds.toFixed(1)} s of video`}</span>
          </div>
        ) : (
          <div className="field">
            <span className="field__label">Background</span>
            <Toggle label="Keep transparency" checked={clear} onChange={setClear} />
            <span className="mo-dialog__note">GIFs loop forever.</span>
          </div>
        )}
      </div>
      {busy && (
        <div className="mo-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((progress ?? 0) * 100)}>
          <div className="mo-progress__fill" style={{ width: `${(progress ?? 0) * 100}%` }} />
        </div>
      )}
    </Dialog>
  )
}
