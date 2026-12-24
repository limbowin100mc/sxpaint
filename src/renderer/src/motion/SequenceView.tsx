// The timeline's Sequence view: video and audio tracks with clips. Drag a
// clip to move it (between tracks of its kind too), drag its edges to trim,
// S or the scissors split at the playhead. Clips snap to other clips' edges,
// the playhead and the soundtrack's beats (Shift drags freely). Every edit is
// one undo step.

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AudioLines, Clapperboard, Eye, EyeOff, FilePlus, Film, ListPlus, Scissors, Trash2, Volume2, VolumeX } from 'lucide-react'
import { editor } from '../engine/editor'
import { IconButton, Select, tooltip } from '../ui/kit'
import { tipWith } from './icons'
import * as M from './motion'
import {
  TRANSITIONS, addTrack, clipEnd, moveClip, nextClip, r3, setClipProps, setTrackProps, setTransition, snapMove, snapPoints, snapTo, trimBounds, trimClip,
  type SeqClip, type SeqTrack, type Sequence, type TransitionKind, type WipeDirection
} from './sequence'
import { addDocClip, deleteSelected, pickMedia, seqEdit, splitAtPlayhead } from './sequence-edit'
import { sequence, useSeqUi } from './sequence-play'

interface Scale {
  w: number
  dur: number
  x(t: number): number
  t(x: number): number
}

const SNAP_PX = 8
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n))

const TRANSITION_LABELS: Record<TransitionKind | 'none', string> = {
  none: 'Cut', crossfade: 'Crossfade', 'dip-black': 'Dip to black', 'dip-white': 'Dip to white', wipe: 'Wipe'
}

function select(id: string, add: boolean): void {
  const sel = useSeqUi.getState().selected
  if (add) useSeqUi.setState({ selected: sel.includes(id) ? sel.filter((x) => x !== id) : [...sel, id] })
  else if (!sel.includes(id) || sel.length > 1) useSeqUi.setState({ selected: [id] })
}

/** A seconds field that commits on Enter or blur. */
function NumField({ label, value, unit = 's', min, max, onCommit }: { label: string; value: number; unit?: string; min: number; max: number; onCommit: (v: number) => void }): ReactNode {
  const [text, setText] = useState<string | null>(null)
  const commit = (): void => {
    if (text === null) return
    const n = parseFloat(text)
    if (Number.isFinite(n) && Math.abs(n - value) > 1e-6) onCommit(clamp(n, min, max))
    setText(null)
  }
  return (
    <label className="sq-field" {...tooltip(label)}>
      <span>{label}</span>
      <input
        className="motion__input num"
        aria-label={label}
        value={text ?? `${+value.toFixed(2)}${unit ? ` ${unit}` : ''}`}
        onFocus={(e) => {
          setText(String(+value.toFixed(2)))
          requestAnimationFrame(() => e.target.select())
        }}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          if (e.key === 'Escape') {
            setText(null)
            ;(e.target as HTMLInputElement).blur()
          }
        }}
      />
    </label>
  )
}

/** Settings of the one picked clip, and the cut after it. */
function Inspector({ s }: { s: Sequence }): ReactNode {
  const sel = useSeqUi((u) => u.selected)
  const clip = sel.length === 1 ? s.clips.find((c) => c.id === sel[0]) : undefined
  const media = clip?.media ? s.media[clip.media] : undefined
  const heard = !!media?.hasAudio && clip?.kind !== 'image'
  const next = clip && clip.kind !== 'audio' ? nextClip(s, clip) : undefined
  const tr = clip ? s.transitions.find((t) => t.clip === clip.id) : undefined
  const set = (label: string, p: Parameters<typeof setClipProps>[2]): void => void seqEdit(label, (x) => setClipProps(x, clip!.id, p))
  const setTr = (kind: TransitionKind | 'none', extra: { duration?: number; direction?: WipeDirection } = {}): void =>
    void seqEdit(kind === 'none' ? 'Remove transition' : 'Transition', (x) => setTransition(x, { clip: clip!.id, kind, duration: extra.duration ?? tr?.duration, direction: extra.direction ?? tr?.direction }))
  return (
    <div className="sq-tools">
      <IconButton small label="Split at the playhead" shortcut="S" onClick={splitAtPlayhead}>
        <Scissors size={14} />
      </IconButton>
      <IconButton small label="Delete the picked clips (leaves a gap)" shortcut="Delete" disabled={!sel.length} onClick={() => deleteSelected(false)}>
        <Trash2 size={14} />
      </IconButton>
      <button type="button" className="sq-text-btn" disabled={!sel.length} onClick={() => deleteSelected(true)} {...tooltip('Delete and close the gap', 'Shift+Delete')}>
        Ripple delete
      </button>
      {clip && (
        <>
          <div className="options__divider" />
          <span className="sq-tools__name" title={clip.name}>{clip.name}</span>
          <NumField label="Speed" unit="×" value={clip.speed} min={0.1} max={10} onCommit={(v) => set('Clip speed', { speed: v })} />
          {heard && (
            <>
              <NumField label="Volume" unit="" value={clip.volume} min={0} max={2} onCommit={(v) => set('Clip volume', { volume: v })} />
              <NumField label="Fade in" value={clip.fadeIn} min={0} max={clip.length} onCommit={(v) => set('Fade in', { fadeIn: v })} />
              <NumField label="Fade out" value={clip.fadeOut} min={0} max={clip.length} onCommit={(v) => set('Fade out', { fadeOut: v })} />
            </>
          )}
          {next && (
            <>
              <div className="options__divider" />
              <span className="sq-tools__label">Into {next.name}</span>
              <Select
                label="Transition to the next clip"
                small
                value={tr?.kind ?? 'none'}
                options={(['none', ...TRANSITIONS] as const).map((k) => ({ value: k, label: TRANSITION_LABELS[k] }))}
                onChange={(v) => setTr(v)}
              />
              {tr && <NumField label="Length" value={tr.duration} min={0.05} max={Math.min(clip.length, next.length)} onCommit={(v) => setTr(tr.kind, { duration: v })} />}
              {tr?.kind === 'wipe' && (
                <Select
                  label="Wipe direction"
                  small
                  value={tr.direction ?? 'left'}
                  options={[{ value: 'left', label: 'To the left' }, { value: 'right', label: 'To the right' }, { value: 'up', label: 'Upward' }, { value: 'down', label: 'Downward' }]}
                  onChange={(v) => setTr('wipe', { direction: v as WipeDirection })}
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}

/** The clip's sound as a mirrored envelope. */
function Wave({ s, clip, width }: { s: Sequence; clip: SeqClip; width: number }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  const media = clip.media ? s.media[clip.media] : undefined
  useLayoutEffect(() => {
    const c = ref.current
    if (!c || !media?.peaks?.length || width < 2) return
    const dpr = window.devicePixelRatio || 1
    const H = 18
    c.width = Math.round(width * dpr)
    c.height = H * dpr
    c.style.width = `${width}px`
    const ctx = c.getContext('2d')!
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, H)
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--ink-2').trim() || '#aaa'
    ctx.globalAlpha = 0.5
    const per = media.peakRate ?? 50
    const span = clip.length * clip.speed
    for (let x = 0; x < width; x++) {
      const a = clip.in + (x / width) * span, b = clip.in + ((x + 1) / width) * span
      let m = 0
      for (let i = Math.floor(a * per); i < Math.min(media.peaks.length, Math.ceil(b * per)); i++) m = Math.max(m, media.peaks[i])
      const h = Math.max(1, m * (H - 2) * Math.min(1, clip.volume))
      ctx.fillRect(x, (H - h) / 2, 1, h)
    }
  }, [media, clip.in, clip.length, clip.speed, clip.volume, width])
  if (!media?.peaks?.length) return null
  return <canvas ref={ref} className="sq-clip__wave" aria-hidden />
}

interface Drag {
  start: number
  length: number
  track: string
  dy: number
}

function ClipBand({ s, clip, scale }: { s: Sequence; clip: SeqClip; scale: Scale }): ReactNode {
  const selected = useSeqUi((u) => u.selected.includes(clip.id))
  const [drag, setDrag] = useState<Drag | null>(null)
  const shown = drag ?? { start: clip.start, length: clip.length, dy: 0 }
  const x1 = scale.x(shown.start), x2 = scale.x(shown.start + shown.length)

  const down = (e: React.PointerEvent<HTMLElement>, mode: 'move' | 'start' | 'end'): void => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    select(clip.id, e.shiftKey || e.ctrlKey)
    M.pause()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    // Keys (S, Delete) go to the timeline while a clip is picked.
    ;(el.closest('.motion__scroll') as HTMLElement | null)?.focus({ preventScroll: true })
    const lane = el.closest('[data-track]') as HTMLElement | null
    const top0 = lane?.getBoundingClientRect().top ?? 0
    const x0 = e.clientX
    const pps = Math.max(1e-6, scale.x(1) - scale.x(0))
    const tol = SNAP_PX / pps
    const pts = snapPoints(s, { exclude: [clip.id], beats: editor.motion.audio?.beats, playhead: M.useMotion.getState().time })
    const b = trimBounds(s, clip.id)
    let next: Drag = { start: clip.start, length: clip.length, track: clip.track, dy: 0 }
    let moved = false
    const move = (ev: PointerEvent): void => {
      if (Math.abs(ev.clientX - x0) > 2 || Math.abs(ev.clientY - e.clientY) > 4) moved = true
      if (!moved) return
      const dt = (ev.clientX - x0) / pps
      const free = ev.shiftKey
      if (mode === 'move') {
        let start = Math.max(0, clip.start + dt)
        if (!free) start = snapMove(start, clip.length, pts, tol)
        let track = next.track, dy = next.dy
        const over = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest('[data-track]') as HTMLElement | null
        if (over && over.dataset.kind === (clip.kind === 'audio' ? 'audio' : 'video')) {
          track = over.dataset.track!
          dy = over.getBoundingClientRect().top - top0
        }
        next = { start, length: clip.length, track, dy }
      } else if (mode === 'start') {
        let start = clamp(clip.start + dt, b.minStart, b.maxStart)
        if (!free) start = clamp(snapTo(start, pts, tol).t, b.minStart, b.maxStart)
        next = { ...next, start, length: clipEnd(clip) - start }
      } else {
        let end = clamp(clipEnd(clip) + dt, b.minEnd, b.maxEnd)
        if (!free) end = clamp(snapTo(end, pts, tol).t, b.minEnd, b.maxEnd)
        next = { ...next, length: end - clip.start }
      }
      setDrag({ ...next })
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      setDrag(null)
      if (!moved) return
      if (mode === 'move') {
        if (Math.abs(next.start - clip.start) < 1e-4 && next.track === clip.track) return
        seqEdit('Move clip', (x) => moveClip(x, clip.id, { start: r3(next.start), track: next.track, mode: 'overwrite' }))
      } else if (mode === 'start') {
        if (Math.abs(next.start - clip.start) > 1e-4) seqEdit('Trim clip', (x) => trimClip(x, clip.id, { start: r3(next.start) }))
      } else if (Math.abs(next.length - clip.length) > 1e-4) seqEdit('Trim clip', (x) => trimClip(x, clip.id, { end: r3(clip.start + next.length) }))
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }

  const media = clip.media ? s.media[clip.media] : undefined
  const width = Math.max(4, x2 - x1)
  const detail = clip.kind === 'doc' ? 'animation' : clip.kind === 'image' ? 'picture' : `${r3(clip.in)}–${r3(clip.in + clip.length * clip.speed)} s`
  return (
    <div
      className="sq-clip"
      data-id={clip.id}
      data-kind={clip.kind}
      data-selected={selected}
      data-muted={!!clip.muted}
      data-dragging={!!drag}
      style={{ left: x1, width, transform: shown.dy ? `translateY(${shown.dy}px)` : undefined }}
      {...tipWith<HTMLDivElement>(`${clip.name} (${detail}${clip.speed !== 1 ? `, ${clip.speed}×` : ''}): drag to move, drag an edge to trim. Shift drags without snapping.`, (e) => down(e, 'move'))}
    >
      <span className="sq-clip__edge" data-edge="start" onPointerDown={(e) => down(e, 'start')} aria-hidden />
      {clip.kind !== 'audio' && media?.hasAudio !== true ? null : <Wave s={s} clip={clip} width={width} />}
      <span className="sq-clip__name">{clip.name}</span>
      <span className="sq-clip__edge" data-edge="end" onPointerDown={(e) => down(e, 'end')} aria-hidden />
    </div>
  )
}

function TransitionChip({ s, clipId, scale }: { s: Sequence; clipId: string; scale: Scale }): ReactNode {
  const tr = s.transitions.find((t) => t.clip === clipId)
  const a = s.clips.find((c) => c.id === clipId)
  if (!tr || !a) return null
  const e = clipEnd(a)
  const x1 = scale.x(e - tr.duration / 2), x2 = scale.x(e + tr.duration / 2)
  return (
    <button
      type="button"
      className="sq-tr"
      data-kind={tr.kind}
      style={{ left: x1, width: Math.max(6, x2 - x1) }}
      {...tipWith<HTMLButtonElement>(`${TRANSITION_LABELS[tr.kind]}${tr.direction ? ` ${tr.direction}` : ''}, ${tr.duration} s: pick it to change it`, (ev) => {
        ev.stopPropagation()
        select(a.id, false)
      })}
    />
  )
}

function TrackRow({ s, track, scale }: { s: Sequence; track: SeqTrack; scale: Scale }): ReactNode {
  const clips = s.clips.filter((c) => c.track === track.id)
  const video = track.kind === 'video'
  return (
    <>
      <div className="mo-label sq-label" data-kind={track.kind} data-off={!!(track.hidden || track.muted)}>
        <span className="mo-fold" aria-hidden>{video ? <Film size={13} /> : <AudioLines size={13} />}</span>
        <span className="mo-label__layer">{track.id}</span>
        <span className="mo-label__name">{track.name}</span>
        {video && (
          <IconButton small label={track.hidden ? 'Show this track' : 'Hide this track'} onClick={() => seqEdit(track.hidden ? 'Show track' : 'Hide track', (x) => setTrackProps(x, track.id, { hidden: !track.hidden }))}>
            {track.hidden ? <EyeOff size={13} /> : <Eye size={13} />}
          </IconButton>
        )}
        <IconButton small label={track.muted ? 'Turn this track\'s sound on' : 'Mute this track'} onClick={() => seqEdit(track.muted ? 'Unmute track' : 'Mute track', (x) => setTrackProps(x, track.id, { muted: !track.muted }))}>
          {track.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
        </IconButton>
      </div>
      <div
        className="mo-lane sq-lane"
        data-track={track.id}
        data-kind={track.kind}
        onPointerDown={() => useSeqUi.getState().selected.length && useSeqUi.setState({ selected: [] })}
      >
        {clips.map((c) => <ClipBand key={c.id} s={s} clip={c} scale={scale} />)}
        {video && clips.map((c) => <TransitionChip key={`tr-${c.id}`} s={s} clipId={c.id} scale={scale} />)}
      </div>
    </>
  )
}

/** The rows of the Sequence view, inside the timeline grid. */
export function SequenceRows({ scale }: { scale: Scale }): ReactNode {
  M.useMotion((m) => m.rev)
  const s = sequence()
  const tracks = s?.tracks ?? [{ id: 'V1', kind: 'video' as const, name: 'Video 1' }, { id: 'A1', kind: 'audio' as const, name: 'Audio 1' }]
  const view = s ?? { tracks, clips: [], transitions: [], media: {} }
  return (
    <>
      <div className="mo-label sq-head">
        <IconButton small label="Add a video, picture or sound at the end of its track" onClick={() => void pickMedia()}>
          <FilePlus size={14} />
        </IconButton>
        <IconButton small label="Add this canvas's animation as a clip" onClick={addDocClip}>
          <Clapperboard size={14} />
        </IconButton>
        <IconButton small label="Add a video track (on top)" onClick={() => seqEdit('Add video track', (x) => addTrack(x, { kind: 'video' }).seq)}>
          <ListPlus size={14} />
        </IconButton>
        <button type="button" className="sq-text-btn" onClick={() => seqEdit('Add audio track', (x) => addTrack(x, { kind: 'audio' }).seq)} {...tooltip('Add an audio track')}>
          + Audio
        </button>
      </div>
      <div className="mo-lane sq-head__lane">
        <Inspector s={view} />
      </div>
      {tracks.map((t) => <TrackRow key={t.id} s={view} track={t} scale={scale} />)}
      {!s?.clips.length && (
        <div className="mo-empty">
          Add videos, pictures and sounds with the file button, or this canvas's animation with the clapperboard. Drag clips to move them, drag their edges to trim, and press S to split at the playhead.
        </div>
      )}
    </>
  )
}
