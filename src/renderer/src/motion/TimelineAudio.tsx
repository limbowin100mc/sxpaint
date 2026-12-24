// Timeline rows for the soundtrack (its waveform, beats and bars) and for
// clip strips on rigs (drag to move, snapping to beats when there are some).

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AudioLines, Clapperboard, Eye, EyeOff, X } from 'lucide-react'
import { editor } from '../engine/editor'
import type { Layer } from '../engine/layer'
import { ui } from '../state/store'
import { IconButton } from '../ui/kit'
import { clipsCall } from './clips'
import { stripLength, type StripData } from './model'
import { soundtrackCall } from './audio'
import { tipWith } from './icons'

interface Scale {
  w: number
  dur: number
  x(t: number): number
  t(x: number): number
}

/** Opens a sound file as the soundtrack (its beats are found as it loads). */
export async function pickSoundtrack(): Promise<void> {
  const f = await window.sxpaint?.openFile([{ name: 'Sounds', extensions: ['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac'] }])
  if (!f?.path) return
  try {
    const res = await soundtrackCall({ path: f.path, fit_timeline: !editor.layers.some((l) => l.motion) })
    const st = res.soundtrack as { bpm?: number; beat_count?: number } | null
    ui().toast(st?.bpm ? `${f.name}: ${Math.round(st.bpm)} BPM, ${st.beat_count} beats` : `${f.name} added`, 'info')
  } catch (err) {
    ui().toast(`Couldn't add ${f.name}. ${(err as Error).message}`, 'error')
  }
}

/** The nearest beat to a time, if it is within `px` on screen. */
export function snapToBeat(t: number, scale: Scale, px = 6): number {
  const beats = editor.motion.audio?.beats
  if (!beats?.length) return t
  let best = t, bd = Infinity
  for (const b of beats) {
    const d = Math.abs(scale.x(b) - scale.x(t))
    if (d < bd) {
      bd = d
      best = b
    }
  }
  return bd <= px ? best : t
}

/** The soundtrack's row: its name, then its waveform with beat and bar lines. */
export function SoundRows({ scale }: { scale: Scale }): ReactNode {
  const a = editor.motion.audio
  const canvas = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const c = canvas.current
    if (!c || !a || scale.w <= 0) return
    const dpr = window.devicePixelRatio || 1
    const H = 26
    c.width = Math.round(scale.w * dpr)
    c.height = H * dpr
    c.style.width = `${scale.w}px`
    const ctx = c.getContext('2d')!
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, scale.w, H)
    const css = getComputedStyle(document.documentElement)
    const ink = css.getPropertyValue('--ink-3').trim() || '#888'
    const ink2 = css.getPropertyValue('--ink-2').trim() || '#aaa'
    const peaks = a.peaks ?? []
    if (peaks.length && a.length > 0) {
      // A mirrored envelope, one column per pixel.
      const per = peaks.length / a.length
      ctx.fillStyle = ink
      ctx.globalAlpha = 0.55
      for (let x = Math.floor(scale.x(Math.max(0, a.offset))); x < Math.min(scale.w, scale.x(a.offset + a.length)); x++) {
        const t0 = scale.t(x) - a.offset, t1 = scale.t(x + 1) - a.offset
        let m = 0
        for (let i = Math.max(0, Math.floor(t0 * per)); i < Math.min(peaks.length, Math.ceil(t1 * per)); i++) m = Math.max(m, peaks[i])
        const h = Math.max(1, m * (H - 6))
        ctx.fillRect(x, (H - h) / 2, 1, h)
      }
      ctx.globalAlpha = 1
    }
    const per = a.beatsPerBar ?? 4
    ;(a.beats ?? []).forEach((b, i) => {
      if (b < 0 || b > scale.dur) return
      const x = Math.round(scale.x(b)) + 0.5
      const bar = i % per === 0
      ctx.strokeStyle = bar ? ink2 : ink
      ctx.globalAlpha = bar ? 0.9 : 0.45
      ctx.beginPath()
      ctx.moveTo(x, bar ? 0 : H * 0.3)
      ctx.lineTo(x, bar ? H : H * 0.7)
      ctx.stroke()
    })
    ctx.globalAlpha = 1
  }, [a, scale.w, scale.dur])
  if (!a) return null
  const muted = a.gain <= 0
  const meta = [a.bpm ? `${Math.round(a.bpm)} BPM` : null, a.beats?.length ? `${a.beats.length} beats` : null].filter(Boolean).join(', ')
  return (
    <>
      <div className="mo-label" data-kind="layer">
        <span className="mo-fold" aria-hidden><AudioLines size={13} /></span>
        <span className="mo-label__layer" title={a.name}>{a.name}</span>
        {meta && <span className="mo-label__meta">{meta}</span>}
        <IconButton small label={muted ? 'Turn the sound on' : 'Mute the sound'} onClick={() => void soundtrackCall({ gain: muted ? 1 : 0 })}>
          {muted ? <EyeOff size={13} /> : <Eye size={13} />}
        </IconButton>
        <IconButton small label="Remove the soundtrack" onClick={() => void soundtrackCall({ remove: true })}>
          <X size={13} />
        </IconButton>
      </div>
      <div className="mo-lane mo-sound" data-kind="layer">
        <canvas ref={canvas} aria-hidden />
      </div>
    </>
  )
}

function StripBand({ strip, scale }: { strip: StripData; scale: Scale }): ReactNode {
  const [shift, setShift] = useState<number | null>(null)
  const action = editor.motion.actions?.find((a) => a.id === strip.action)
  const len = stripLength(strip, action)
  const start = shift ?? strip.start
  const x1 = scale.x(start), x2 = scale.x(start + len)
  const down = (e: React.PointerEvent<HTMLButtonElement>): void => {
    if (e.button !== 0) return
    e.stopPropagation()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const x0 = e.clientX
    let next = strip.start
    const move = (ev: PointerEvent): void => {
      const raw = strip.start + scale.t(ev.clientX - x0) - scale.t(0)
      next = ev.shiftKey ? raw : snapToBeat(raw, scale)
      next = Math.round(next * 1000) / 1000
      setShift(next)
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      setShift(null)
      if (Math.abs(next - strip.start) > 1e-6) clipsCall({ strips: { update: [{ id: strip.id, start: next }] } })
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }
  const reps = Math.max(1, Math.min(64, Math.ceil(strip.repeat ?? 1)))
  return (
    <button
      type="button"
      className="mo-band mo-strip"
      data-on={!strip.muted}
      data-kind={action?.kind ?? 'action'}
      style={{ left: x1, width: Math.max(6, x2 - x1) }}
      {...tipWith<HTMLButtonElement>(`${action?.name ?? 'Missing clip'}: drag to move it (it snaps to beats; Shift drags freely).`, down)}
    >
      {reps > 1 &&
        Array.from({ length: reps - 1 }, (_, i) => <span key={i} className="mo-strip__cut" style={{ left: `${((i + 1) / (strip.repeat ?? 1)) * 100}%` }} />)}
      <span className="mo-band__text">{action?.name ?? '?'}</span>
    </button>
  )
}

/** A layer's clip strips, one row. */
export function StripRows({ layer, scale }: { layer: Layer; scale: Scale }): ReactNode {
  const strips = layer.motion?.strips ?? []
  if (!strips.length) return null
  const anyOn = strips.some((s) => !s.muted)
  return (
    <>
      <div className="mo-label" data-kind="effect" data-off={!anyOn}>
        <Clapperboard size={13} aria-hidden />
        <span className="mo-label__name">Clips</span>
        <IconButton
          small
          label={anyOn ? 'Mute the clips' : 'Play the clips'}
          onClick={() => clipsCall({ strips: { update: strips.map((s) => ({ id: s.id, muted: anyOn })) } })}
        >
          {anyOn ? <Eye size={13} /> : <EyeOff size={13} />}
        </IconButton>
      </div>
      <div className="mo-lane" data-kind="effect">
        {strips.map((s) => <StripBand key={s.id} strip={s} scale={scale} />)}
      </div>
    </>
  )
}
