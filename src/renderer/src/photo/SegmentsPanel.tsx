import { useState, type ReactNode } from 'react'
import { ChevronDown, Download, FolderDown, ImagePlus, Layers2, RefreshCw, ScanSearch, Type } from 'lucide-react'
import { IconButton, tooltip } from '../ui/kit'
import {
  analyzeDocument, cancelAnalysis, downloadAllSegments, downloadSegment, groupSegments, openPhotoWithDialog,
  renameSegment, segmentToLayer, selectSegment, setHover, toggleFold, usePhoto, type Segment
} from './segments'
import './photo.css'

const STAGE_TEXT: Record<string, string> = {
  download: 'Downloading the models',
  load: 'Starting up',
  scan: 'Finding segments',
  name: 'Naming segments',
  finish: 'Finishing'
}

function Thumb({ seg }: { seg: Segment }): ReactNode {
  return (
    <span className="seg__thumb">
      <img src={seg.thumb} alt="" draggable={false} />
    </span>
  )
}

function SegmentRow({ seg, child }: { seg: Segment; child?: boolean }): ReactNode {
  const selected = usePhoto((s) => s.selected === seg.id)
  const [renaming, setRenaming] = useState(false)
  return (
    <div
      className={`seg${child ? ' seg--child' : ''}`}
      role="option"
      aria-selected={selected}
      tabIndex={0}
      onPointerEnter={() => setHover(seg.id)}
      onPointerLeave={() => setHover(null)}
      onFocus={() => setHover(seg.id)}
      onBlur={() => setHover(null)}
      onClick={() => selectSegment(seg.id)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          e.stopPropagation()
          selectSegment(seg.id)
        } else if (e.key === 'F2') setRenaming(true)
      }}
    >
      <Thumb seg={seg} />
      <span className="seg__name" onDoubleClick={() => setRenaming(true)}>
        {renaming ? (
          <input
            autoFocus
            defaultValue={seg.label}
            aria-label="Segment name"
            onClick={(e) => e.stopPropagation()}
            onFocus={(e) => e.target.select()}
            onBlur={(e) => {
              renameSegment(seg.id, e.target.value)
              setRenaming(false)
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              if (e.key === 'Escape') setRenaming(false)
            }}
          />
        ) : (
          <>
            {seg.kind === 'text' && <Type size={12} className="seg__kind" aria-label="Text" />}
            <span>{seg.label}</span>
          </>
        )}
      </span>
      <span className="seg__actions" onClick={(e) => e.stopPropagation()}>
        <IconButton small label="Copy to its own layer" side="top" onClick={() => segmentToLayer(seg.id)}>
          <Layers2 size={14} />
        </IconButton>
        <IconButton small label="Save as PNG" side="top" onClick={() => void downloadSegment(seg.id)}>
          <Download size={14} />
        </IconButton>
      </span>
    </div>
  )
}

function Group({ label, items }: { label: string; items: Segment[] }): ReactNode {
  const folded = usePhoto((s) => !!s.folded[label])
  if (items.length === 1) return <SegmentRow seg={items[0]} />
  return (
    <div className="seg-group" role="group" aria-label={label}>
      <button type="button" className="seg seg--head" aria-expanded={!folded} onClick={() => toggleFold(label)}>
        <Thumb seg={items[0]} />
        <span className="seg__name">
          <span>{label}</span>
        </span>
        <span className="seg__count">{items.length}</span>
        <ChevronDown size={14} className="seg__chevron" />
      </button>
      {!folded && items.map((s) => <SegmentRow key={s.id} seg={s} child />)}
    </div>
  )
}

function Working(): ReactNode {
  const progress = usePhoto((s) => s.progress)
  const stage = progress?.stage ?? 'load'
  // Loading has no meaningful percentage, so its bar just pulses.
  const known = stage !== 'load'
  const pct = Math.round((progress?.progress ?? 0) * 100)
  return (
    <div className="seg-state">
      <div className="seg-progress" role="status" aria-live="polite">
        <div className="seg-progress__row">
          <span className="seg-progress__stage">{STAGE_TEXT[stage]}</span>
          {known && <span className="seg-progress__pct">{pct}%</span>}
        </div>
        <div className="seg-progress__bar" data-pulse={!known}>
          <span style={{ width: known ? `${pct}%` : undefined }} />
        </div>
        <span className="seg-progress__note">
          {stage === 'download'
            ? `${progress?.note ?? ''}. This happens once; after that it works offline.`
            : stage === 'load'
              ? 'Loading the models into memory.'
              : progress?.note ?? ''}
        </span>
      </div>
      <div className="seg-skeleton" aria-hidden>
        {[72, 54, 88, 61, 46].map((w, i) => (
          <div key={i} className="seg-skeleton__row" style={{ animationDelay: `${i * 90}ms` }}>
            <span className="seg__thumb" />
            <span style={{ width: `${w}%` }} />
          </div>
        ))}
      </div>
      <button type="button" className="btn" onClick={cancelAnalysis}>
        Cancel
      </button>
    </div>
  )
}

function Intro({ error }: { error: string | null }): ReactNode {
  return (
    <div className="seg-state seg-state--intro">
      <h3>{error ? "That didn't work" : 'Photo edit'}</h3>
      <p>
        {error ??
          'Drop a photo onto the canvas, or open one. Every object in it is found, named and cut out, ready to save, move or put on its own layer.'}
      </p>
      <div className="seg-state__buttons">
        <button type="button" className="btn btn--primary" onClick={() => void openPhotoWithDialog()}>
          <ImagePlus size={15} />
          Open a photo
        </button>
        <button type="button" className="btn" onClick={() => void analyzeDocument()}>
          <ScanSearch size={15} />
          {error ? 'Try again' : 'Use this picture'}
        </button>
      </div>
    </div>
  )
}

export function SegmentsPanel(): ReactNode {
  const status = usePhoto((s) => s.status)
  const segments = usePhoto((s) => s.segments)
  const summary = usePhoto((s) => s.summary)
  const error = usePhoto((s) => s.error)

  if (status === 'working') return <Working />
  if (status !== 'done') return <Intro error={status === 'error' ? error : null} />

  if (segments.length === 0) {
    return (
      <div className="seg-state seg-state--intro">
        <h3>Nothing stood out</h3>
        <p>No separate objects were found in this picture. Photos and artwork with distinct subjects work best.</p>
        <div className="seg-state__buttons">
          <button type="button" className="btn btn--primary" onClick={() => void openPhotoWithDialog()}>
            <ImagePlus size={15} />
            Open another photo
          </button>
        </div>
      </div>
    )
  }

  const groups = groupSegments(segments)
  return (
    <>
      <div className="seg-toolbar">
        <span className="seg-toolbar__summary">{summary}</span>
        <button type="button" className="seg-pill" onClick={() => void downloadAllSegments()} {...tooltip('Save every segment as a PNG', undefined, "bottom")}>
          <FolderDown size={13} />
          Download all
        </button>
      </div>
      <div className="seg-list" role="listbox" aria-label="Segments" onPointerLeave={() => setHover(null)}>
        {groups.map((g) => (
          <Group key={`${g.items[0].kind}:${g.label}`} label={g.label} items={g.items} />
        ))}
      </div>
      <div className="panel__footer">
        <IconButton label="Open a photo" onClick={() => void openPhotoWithDialog()}>
          <ImagePlus size={16} />
        </IconButton>
        <IconButton label="Find segments again" onClick={() => void analyzeDocument()}>
          <RefreshCw size={15} />
        </IconButton>
        <span className="seg-hint">Click to select, double-click to rename</span>
      </div>
    </>
  )
}
