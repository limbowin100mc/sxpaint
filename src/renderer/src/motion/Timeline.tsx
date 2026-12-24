// The Motion timeline: transport controls, a time ruler, and one row per
// layer with its keyframed properties and loops underneath (Figma Motion's
// layout). Docked across the bottom of the window.

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  ChevronDown, ChevronLeft, ChevronRight, Download, Eye, EyeOff, Film, Music, Pause, Play, Repeat, Route, SkipBack, SkipForward, Spline, Video, X
} from 'lucide-react'
import { editor } from '../engine/editor'
import type { Layer } from '../engine/layer'
import { useEditor } from '../hooks/useEditor'
import { ui, useUi } from '../state/store'
import { IconButton, Popover, Select, tooltip } from '../ui/kit'
import { EaseGlyph, EasePicker } from './EasePicker'
import { GraphView } from './GraphView'
import { easeLabel } from './easing'
import { EffectIcon, tipWith } from './icons'
import {
  FPS_OPTIONS, MAX_DURATION, PROP_IDS, effectDef, effectParam, formatChannel, keyTimes, trackTimes,
  type Effect, type Keyframe, type MotionPath, type PropId
} from './model'
import * as M from './motion'
import { pickSoundtrack, SoundRows, StripRows } from './TimelineAudio'
import { SequenceRows } from './SequenceView'
import { deleteSelected, splitAtPlayhead } from './sequence-edit'
import { useSeqUi } from './sequence-play'
import './motion.css'

const PAD = 14
const useMotion = M.useMotion

interface Scale {
  w: number
  dur: number
  x(t: number): number
  t(x: number): number
}

function makeScale(w: number, dur: number): Scale {
  const span = Math.max(1, w - PAD * 2)
  return { w, dur, x: (t) => PAD + (t / dur) * span, t: (x) => ((x - PAD) / span) * dur }
}

const fmtTime = (t: number): string => t.toFixed(2)

/** Drags the playhead from a pointer-down, using `origin` for x. */
function scrub(e: React.PointerEvent, origin: HTMLElement, scale: Scale): void {
  if (e.button !== 0) return
  e.preventDefault()
  M.pause()
  const el = e.currentTarget as HTMLElement
  el.setPointerCapture(e.pointerId)
  const at = (cx: number): void => M.setTime(scale.t(cx - origin.getBoundingClientRect().left), true)
  at(e.clientX)
  const move = (ev: PointerEvent): void => at(ev.clientX)
  const up = (): void => {
    el.removeEventListener('pointermove', move)
    el.removeEventListener('pointerup', up)
    el.removeEventListener('pointercancel', up)
  }
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', up)
}

// ── Transport bar ─────────────────────────────────────────────────────────

function Timecode(): ReactNode {
  const time = useMotion((s) => s.time)
  useEditor('motion')
  const { fps } = editor.motion
  const duration = M.span()
  const frame = Math.round(time * fps)
  const frames = Math.round(duration * fps)
  return (
    <div className="motion__time" aria-live="off">
      <span className="motion__now">{fmtTime(time)}</span>
      <span className="motion__total">/ {fmtTime(duration)} s</span>
      <span className="motion__frame">Frame {frame} of {frames}</span>
    </div>
  )
}

function LengthField(): ReactNode {
  useEditor('motion')
  const [text, setText] = useState<string | null>(null)
  const value = editor.motion.duration
  const commitText = (): void => {
    if (text === null) return
    const n = parseFloat(text)
    if (Number.isFinite(n) && n > 0) {
      M.setDoc({ duration: Math.min(MAX_DURATION, n) }, 'Timeline length')
      M.commit()
    }
    setText(null)
  }
  return (
    <label className="motion__field" {...tooltip('Timeline length in seconds')}>
      <span>Length</span>
      <input
        className="motion__input num"
        aria-label="Timeline length in seconds"
        value={text ?? `${+value.toFixed(2)} s`}
        onFocus={(e) => {
          setText(String(+value.toFixed(2)))
          requestAnimationFrame(() => e.target.select())
        }}
        onChange={(e) => setText(e.target.value)}
        onBlur={commitText}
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

function Transport(): ReactNode {
  const playing = useMotion((s) => s.playing)
  const autoKey = useMotion((s) => s.autoKey)
  const graph = useMotion((s) => s.graph)
  const seqView = useSeqUi((s) => s.view)
  useEditor('motion')
  const d = editor.motion
  return (
    <div className="motion__bar">
      <button
        type="button"
        className="motion__play"
        onClick={M.togglePlay}
        {...tooltip(playing ? 'Pause' : 'Play', 'Shift+Space')}
      >
        {playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
      </button>
      <IconButton label="Go to start" shortcut="Home" onClick={() => { M.pause(); M.setTime(0) }}>
        <SkipBack size={15} />
      </IconButton>
      <IconButton label="Previous keyframe" shortcut="Alt+," onClick={() => M.jumpKey(-1)}>
        <ChevronLeft size={16} />
      </IconButton>
      <IconButton label="Next keyframe" shortcut="Alt+." onClick={() => M.jumpKey(1)}>
        <ChevronRight size={16} />
      </IconButton>
      <IconButton label="Go to end" shortcut="End" onClick={() => { M.pause(); M.setTime(M.span()) }}>
        <SkipForward size={15} />
      </IconButton>
      <Timecode />
      <div className="options__divider" />
      <LengthField />
      <Select
        label="Frames per second"
        small
        value={String(d.fps)}
        options={FPS_OPTIONS.map((f) => ({ value: String(f), label: `${f} fps` }))}
        onChange={(v) => {
          M.setDoc({ fps: Number(v) }, 'Frame rate')
          M.commit()
        }}
      />
      <IconButton
        label={d.loop ? 'Loop is on: playback starts over at the end' : 'Loop is off: playback stops at the end'}
        pressed={d.loop}
        onClick={() => {
          M.setDoc({ loop: !d.loop }, d.loop ? 'Play once' : 'Loop playback')
          M.commit()
        }}
      >
        <Repeat size={15} />
      </IconButton>
      <div className="options__divider" />
      <button
        type="button"
        className="motion__autokey"
        aria-pressed={autoKey}
        onClick={() => M.useMotion.setState({ autoKey: !autoKey })}
        {...tooltip(autoKey ? 'Auto-key is on: changing a value records a keyframe' : 'Auto-key is off: changing an un-keyed value sets it for the whole timeline')}
      >
        <span className="motion__rec" aria-hidden />
        Auto-key
      </button>
      <IconButton
        label={seqView ? 'Show keyframe rows' : 'Show the sequence: video and audio tracks with clips to cut, trim and join'}
        pressed={seqView}
        onClick={() => useSeqUi.setState({ view: !seqView })}
      >
        <Film size={15} />
      </IconButton>
      <IconButton
        label={graph ? 'Show keyframe rows' : 'Show curves (graph editor) for the picked layer'}
        shortcut="Ctrl+Tab"
        pressed={graph}
        onClick={() => M.useMotion.setState({ graph: !graph })}
      >
        <Spline size={15} />
      </IconButton>
      <IconButton label={d.audio ? `Change the soundtrack (${d.audio.name})` : 'Add a soundtrack: it plays along, its beats show here, and exports carry it'} onClick={() => void pickSoundtrack()}>
        <Music size={15} />
      </IconButton>
      <span className="motion__spacer" />
      <button type="button" className="btn" onClick={() => ui().openDialog('export-motion')}>
        <Download size={14} />
        Export
      </button>
      <IconButton label="Close timeline" shortcut="Ctrl+Shift+M" onClick={M.closeMotion}>
        <X size={16} />
      </IconButton>
    </div>
  )
}

// ── Ruler and playhead ────────────────────────────────────────────────────

const STEPS = [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60]

function Ruler({ scale, onMeasure }: { scale: Scale; onMeasure: (el: HTMLDivElement) => void }): ReactNode {
  const wrap = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const time = useMotion((s) => s.time)
  const theme = useUi((s) => s.theme)
  const fps = editor.motion.fps

  useLayoutEffect(() => {
    if (wrap.current) onMeasure(wrap.current)
  })

  useLayoutEffect(() => {
    const c = canvas.current
    if (!c || scale.w <= 0) return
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
    const pps = (scale.w - PAD * 2) / scale.dur
    const major = STEPS.find((s) => s * pps >= 64) ?? 60
    const minorCands = [major / 10, major / 5, major / 4, major / 2, 1 / fps].filter((s) => s * pps >= 7 && s < major)
    const minor = minorCands.length ? Math.min(...minorCands) : major
    ctx.strokeStyle = ink
    ctx.fillStyle = ink
    ctx.font = '10.5px "Instrument Sans Variable", sans-serif'
    ctx.lineWidth = 1
    ctx.beginPath()
    const count = Math.floor(scale.dur / minor + 1e-6)
    for (let i = 0; i <= count; i++) {
      const t = i * minor
      const x = Math.round(scale.x(t)) + 0.5
      const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6
      ctx.moveTo(x, H)
      ctx.lineTo(x, H - (isMajor ? 9 : 4))
      if (isMajor) ctx.fillText(major >= 1 ? `${Math.round(t)}s` : `${+t.toFixed(2)}s`, x + 3, 11)
    }
    ctx.stroke()
  }, [scale, fps, theme])

  return (
    <div
      ref={wrap}
      className="mo-ruler"
      {...tipWith<HTMLDivElement>('Drag to scrub', (e) => wrap.current && scrub(e, wrap.current, scale))}
    >
      <canvas ref={canvas} aria-hidden />
      <div className="mo-head" style={{ left: scale.x(time) }} aria-hidden />
    </div>
  )
}

function PlayheadLine({ scale }: { scale: Scale }): ReactNode {
  const time = useMotion((s) => s.time)
  // Whole pixels keep the line crisp in the paint color.
  return <div className="mo-playhead" style={{ left: `calc(var(--mo-left) + ${Math.round(scale.x(time))}px)` }} aria-hidden />
}

// ── Rows ──────────────────────────────────────────────────────────────────

/** Diamond for a keyframe; drag to move (with every selected keyframe). */
function KeyDiamond({ k, layer, scale, selected, onEase }: {
  k: Keyframe
  layer: Layer | null
  scale: Scale
  selected: boolean
  onEase: (anchor: HTMLElement, ids: string[], ease: string) => void
}): ReactNode {
  const down = (e: React.PointerEvent<HTMLButtonElement>): void => {
    e.stopPropagation()
    if (e.button === 2) return
    const el = e.currentTarget
    el.closest<HTMLElement>('.motion__scroll')?.focus({ preventScroll: true })
    if (layer && layer.id !== editor.activeId) editor.setActiveLayer(layer.id)
    if (e.shiftKey) {
      M.selectKeys([k.id], true)
      return
    }
    const sel = M.useMotion.getState().selected
    const ids = sel.includes(k.id) ? sel : [k.id]
    if (!sel.includes(k.id)) M.selectKeys([k.id])
    el.setPointerCapture(e.pointerId)
    const startX = e.clientX
    let dragging = false
    const move = (ev: PointerEvent): void => {
      const dx = ev.clientX - startX
      if (!dragging && Math.abs(dx) > 3) {
        dragging = true
        M.pause()
        M.startKeyDrag(ids)
      }
      if (dragging) M.dragKeys((dx / Math.max(1, scale.w - PAD * 2)) * scale.dur)
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      if (dragging) M.endKeyDrag()
      else {
        M.pause()
        M.setTime(k.t)
      }
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }
  return (
    <button
      type="button"
      className="mo-key"
      data-selected={selected}
      style={{ left: scale.x(k.t) }}
      aria-label={`Keyframe at ${fmtTime(k.t)} seconds`}
      onPointerDown={down}
      onContextMenu={(e) => {
        e.preventDefault()
        const sel = M.useMotion.getState().selected
        const ids = sel.includes(k.id) ? sel : [k.id]
        if (!sel.includes(k.id)) M.selectKeys([k.id])
        onEase(e.currentTarget, ids, k.ease)
      }}
    />
  )
}

function PropLane({ layer, keys, scale, selected, onEase }: {
  layer: Layer | null
  keys: Keyframe[]
  scale: Scale
  selected: string[]
  onEase: (anchor: HTMLElement, ids: string[], ease: string) => void
}): ReactNode {
  return (
    <div className="mo-lane" data-kind="prop">
      {keys.slice(0, -1).map((a, i) => {
        const b = keys[i + 1]
        const x1 = scale.x(a.t), x2 = scale.x(b.t)
        const ids = selected.includes(a.id) ? selected : [a.id]
        return (
          <button
            key={a.id}
            type="button"
            className="mo-seg"
            style={{ left: x1, width: Math.max(0, x2 - x1) }}
            onClick={(e) => onEase(e.currentTarget, ids, a.ease)}
            {...tipWith(`${easeLabel(a.ease)}. Click to change the easing.`, (e) => e.stopPropagation())}
          >
            {x2 - x1 > 34 && <EaseGlyph ease={a.ease} size={16} />}
          </button>
        )
      })}
      {keys.map((k) => (
        <KeyDiamond key={k.id} k={k} layer={layer} scale={scale} selected={selected.includes(k.id)} onEase={onEase} />
      ))}
    </div>
  )
}

function PropLabel({ layer, prop }: { layer: Layer | null; prop: string }): ReactNode {
  const time = useMotion((s) => s.time)
  const here = M.keyAt(layer, prop, time)
  const def = M.channelInfo(layer, prop)
  return (
    <div className="mo-label" data-kind="prop">
      <span className="mo-label__name" title={def.label}>{def.label}</span>
      <span className="mo-label__value num">{formatChannel(def, M.valueAt(layer, prop, time))}</span>
      <button
        type="button"
        className="mo-diamond"
        data-state={here ? 'key' : 'animated'}
        onClick={() => M.toggleKey(layer, prop)}
        {...tooltip(here ? 'Remove the keyframe at the playhead' : 'Add a keyframe at the playhead')}
      />
    </div>
  )
}

/** Channels of a track set in a stable order: layer properties, then 3D, then effects. */
function orderedChannels(tracks: Record<string, Keyframe[]> | undefined): string[] {
  const keys = Object.keys(tracks ?? {}).filter((k) => tracks![k]?.length)
  const rank = (k: string): number => {
    const i = PROP_IDS.indexOf(k as PropId)
    if (i >= 0) return i
    return k.startsWith('scene:') ? 100 : k.startsWith('obj:') ? 200 : 300
  }
  return keys.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
}

function PathBand({ path, scale, label }: { path: MotionPath; scale: Scale; label: string }): ReactNode {
  const loop = path.cycles > 0
  const x1 = loop ? PAD : scale.x(path.start), x2 = loop ? scale.w - PAD : scale.x(path.end)
  return (
    <div className="mo-lane" data-kind="effect">
      <div className="mo-band" data-on style={{ left: x1, width: Math.max(4, x2 - x1) }} title={label}>
        <span className="mo-band__text">{loop ? `${path.cycles} ${path.cycles === 1 ? 'lap' : 'laps'} along the path` : 'Along the path'}</span>
      </div>
    </div>
  )
}

/** The document camera's tracks, above the layers. */
function CameraRows({ scale, onEase }: { scale: Scale; onEase: (anchor: HTMLElement, ids: string[], ease: string) => void }): ReactNode {
  const selected = useMotion((s) => s.selected)
  const cam = editor.motion.camera
  const keys = orderedChannels(cam)
  if (!keys.length) return null
  const times = trackTimes(cam)
  return (
    <>
      <div className="mo-label" data-kind="layer">
        <span className="mo-fold" aria-hidden><Video size={13} /></span>
        <span className="mo-label__layer">Camera</span>
        <span className="mo-label__meta">{keys.length} keyed</span>
      </div>
      <div className="mo-lane" data-kind="layer">
        {times.map((t) => <span key={t} className="mo-dot" style={{ left: scale.x(t) }} />)}
      </div>
      {keys.map((k) => (
        <Fragment key={k}>
          <PropLabel layer={null} prop={k} />
          <PropLane layer={null} keys={cam![k]} scale={scale} selected={selected} onEase={onEase} />
        </Fragment>
      ))}
    </>
  )
}

function EffectBand({ effect, scale, layer }: { effect: Effect; scale: Scale; layer: Layer }): ReactNode {
  const def = effectDef(effect.type)
  const turns = !!def?.params.some((p) => p.key === 'turns')
  const n = Math.round(Number(effectParam(effect, turns ? 'turns' : 'cycles')) || 1)
  const reps = Math.max(1, Math.min(48, Math.abs(n)))
  const w = Math.max(0, scale.w - PAD * 2)
  // One wave per cycle: a picture of how often the loop repeats.
  const path = Array.from({ length: reps }, (_, i) => {
    const x0 = (i / reps) * w, x1 = ((i + 1) / reps) * w
    const xm = (x0 + x1) / 2
    return `M${x0},9 Q${(x0 + xm) / 2},-3 ${xm},9 T${x1},9`
  }).join(' ')
  const plural = (word: string): string => `${n} ${Math.abs(n) === 1 ? word : `${word}s`}`
  const detail = effect.type === 'drift'
    ? `${String(effectParam(effect, 'direction')).replace('-', ' ')}, ${plural('lap')}`
    : plural(turns ? 'turn' : 'cycle')
  return (
    <div className="mo-lane" data-kind="effect">
      <button
        type="button"
        className="mo-band"
        data-on={effect.on}
        style={{ left: PAD, width: w }}
        onClick={() => editor.setActiveLayer(layer.id)}
        {...tipWith(`${def?.label ?? 'Loop'} runs the whole timeline and repeats seamlessly. Edit it in the Motion panel.`, (e) => e.stopPropagation())}
      >
        <svg className="mo-band__wave" width={w} height={18} viewBox={`0 0 ${w} 18`} preserveAspectRatio="none" aria-hidden>
          <path d={path} />
        </svg>
        <span className="mo-band__text">{detail}</span>
      </button>
    </div>
  )
}

function LayerRows({ layer, scale, onEase }: {
  layer: Layer
  scale: Scale
  onEase: (anchor: HTMLElement, ids: string[], ease: string) => void
}): ReactNode {
  const folded = useMotion((s) => !!s.folded[layer.id])
  const selected = useMotion((s) => s.selected)
  const m = layer.motion
  const props = orderedChannels(m?.tracks)
  const effects = m?.effects ?? []
  const paths: [string, MotionPath][] = [
    ...(m?.path ? [['Path', m.path] as [string, MotionPath]] : []),
    ...Object.entries(m?.objPaths ?? {}).map(([id, p]) => [`${M.channelInfo(layer, `obj:${id}:x`).label.split(' · ')[0]} path`, p] as [string, MotionPath])
  ]
  const strips = m?.strips ?? []
  const has = props.length > 0 || effects.length > 0 || paths.length > 0 || strips.length > 0
  const active = layer.id === editor.activeId
  const times = keyTimes(m)
  const meta: string[] = []
  if (props.length) meta.push(`${props.length} keyed`)
  if (effects.length) meta.push(`${effects.length} ${effects.length === 1 ? 'loop' : 'loops'}`)
  if (paths.length) meta.push(paths.length === 1 ? 'path' : `${paths.length} paths`)
  if (strips.length) meta.push(strips.length === 1 ? '1 clip' : `${strips.length} clips`)

  return (
    <>
      <div className="mo-label" data-kind="layer" data-active={active} data-hidden={!layer.visible}>
        <button
          type="button"
          className="mo-fold"
          disabled={!has}
          aria-label={folded ? 'Show tracks' : 'Hide tracks'}
          aria-expanded={has ? !folded : undefined}
          onClick={() => M.useMotion.setState((s) => ({ folded: { ...s.folded, [layer.id]: !folded } }))}
        >
          {has && (folded ? <ChevronRight size={13} /> : <ChevronDown size={13} />)}
        </button>
        <button type="button" className="mo-label__layer" onClick={() => editor.setActiveLayer(layer.id)}>
          {layer.name}
        </button>
        {meta.length > 0 && <span className="mo-label__meta">{meta.join(', ')}</span>}
      </div>
      <div className="mo-lane" data-kind="layer" data-active={active}>
        {times.length > 1 && (
          <div className="mo-span" style={{ left: scale.x(times[0]), width: scale.x(times[times.length - 1]) - scale.x(times[0]) }} />
        )}
        {effects.some((e) => e.on) && <div className="mo-loopline" style={{ left: PAD, right: PAD }} />}
        {times.map((t) => (
          <span key={t} className="mo-dot" style={{ left: scale.x(t) }} />
        ))}
      </div>
      {!folded &&
        paths.map(([label, p]) => (
          <Fragment key={label}>
            <div className="mo-label" data-kind="effect">
              <Route size={13} aria-hidden />
              <span className="mo-label__name">{label}</span>
            </div>
            <PathBand path={p} scale={scale} label={label} />
          </Fragment>
        ))}
      {!folded && <StripRows layer={layer} scale={scale} />}
      {!folded &&
        props.map((p) => (
          <Fragment key={p}>
            <PropLabel layer={layer} prop={p} />
            <PropLane layer={layer} keys={m!.tracks[p]!} scale={scale} selected={selected} onEase={onEase} />
          </Fragment>
        ))}
      {!folded &&
        effects.map((e) => (
          <Fragment key={e.id}>
            <div className="mo-label" data-kind="effect" data-off={!e.on}>
              <EffectIcon type={e.type} size={13} />
              <span className="mo-label__name">{effectDef(e.type)?.label}</span>
              <IconButton small label={e.on ? 'Turn this loop off' : 'Turn this loop on'} onClick={() => M.toggleEffect(layer, e.id)}>
                {e.on ? <Eye size={13} /> : <EyeOff size={13} />}
              </IconButton>
            </div>
            <EffectBand effect={e} scale={scale} layer={layer} />
          </Fragment>
        ))}
    </>
  )
}

// ── Panel ─────────────────────────────────────────────────────────────────

function ResizeHandle(): ReactNode {
  const down = (e: React.PointerEvent<HTMLDivElement>): void => {
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const startY = e.clientY, startH = M.useMotion.getState().height
    const move = (ev: PointerEvent): void => {
      const h = Math.round(Math.min(window.innerHeight * 0.7, Math.max(150, startH + startY - ev.clientY)))
      M.useMotion.setState({ height: h })
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }
  return <div className="motion__resize" onPointerDown={down} role="separator" aria-orientation="horizontal" aria-label="Resize timeline" />
}

function TimelinePanel(): ReactNode {
  useEditor('layers', 'motion', 'doc', 'history')
  useMotion((s) => s.rev)
  const height = useMotion((s) => s.height)
  const graph = useMotion((s) => s.graph)
  const seqView = useSeqUi((s) => s.view)
  const [width, setWidth] = useState(0)
  const ruler = useRef<HTMLDivElement | null>(null)
  const observer = useRef<ResizeObserver | null>(null)
  const [ease, setEase] = useState<{ anchor: { current: HTMLElement }; ids: string[]; ease: string } | null>(null)

  useEffect(() => () => observer.current?.disconnect(), [])

  const measure = (el: HTMLDivElement): void => {
    if (ruler.current === el) return
    ruler.current = el
    observer.current?.disconnect()
    observer.current = new ResizeObserver(() => setWidth(el.clientWidth))
    observer.current.observe(el)
    setWidth(el.clientWidth)
  }

  const scale = makeScale(width, M.span())
  const layers = [...editor.layers].reverse()
  const anyMotion = editor.layers.some((l) => l.motion || l.generator) || !!editor.motion.camera || !!editor.motion.audio

  const onKey = (e: React.KeyboardEvent): void => {
    if (seqView && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // The Sequence view: S splits, Delete removes (Shift closes the gap), Escape lets go.
      const picked = useSeqUi.getState().selected
      if (e.key === 's' || e.key === 'S') splitAtPlayhead()
      else if ((e.key === 'Delete' || e.key === 'Backspace') && picked.length) deleteSelected(e.shiftKey)
      else if (e.key === 'Escape' && picked.length) useSeqUi.setState({ selected: [] })
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') M.stepFrame(e.key === 'ArrowLeft' ? -1 : 1)
      else return
      e.preventDefault()
      e.stopPropagation()
      return
    }
    const sel = M.useMotion.getState().selected
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel.length) M.deleteKeys()
    else if (e.key === 'Escape' && sel.length) M.selectKeys([])
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') M.stepFrame(e.key === 'ArrowLeft' ? -1 : 1)
    else if (e.key === 'Tab' && (e.ctrlKey || e.metaKey)) M.useMotion.setState({ graph: !M.useMotion.getState().graph })
    else if (e.key === 'a' && (e.ctrlKey || e.metaKey)) {
      M.selectKeys(M.allKeyIds())
    } else return
    e.preventDefault()
    e.stopPropagation()
  }

  return (
    <section className="motion" style={{ height }} aria-label="Motion timeline">
      <ResizeHandle />
      <Transport />
      <div className="motion__scroll" tabIndex={0} onKeyDown={onKey} aria-label="Tracks">
        <div
          className="motion__grid"
          onPointerDown={(e) => {
            // Empty space: clear the keyframe selection and move the playhead.
            const t = e.target as HTMLElement
            if (!ruler.current || !(t.classList.contains('mo-lane') || t.classList.contains('motion__grid') || t.classList.contains('mo-empty'))) return
            ;(e.currentTarget.parentElement as HTMLElement).focus({ preventScroll: true })
            M.selectKeys([])
            scrub(e, ruler.current, scale)
          }}
        >
          <div className="mo-corner">{seqView ? 'Sequence' : 'Layers'}</div>
          <Ruler scale={scale} onMeasure={measure} />
          {seqView && <SequenceRows scale={scale} />}
          {!seqView && graph && width > 0 && <GraphView scale={scale} height={height - 78} />}
          {!seqView && !graph && <SoundRows scale={scale} />}
          {!seqView && !graph && <CameraRows scale={scale} onEase={(anchor, ids, e) => setEase({ anchor: { current: anchor }, ids, ease: e })} />}
          {!seqView && !graph &&
            layers.map((l) => (
              <LayerRows key={l.id} layer={l} scale={scale} onEase={(anchor, ids, e) => setEase({ anchor: { current: anchor }, ids, ease: e })} />
            ))}
          {!seqView && !graph && !anyMotion && (
            <div className="mo-empty">
              Pick a layer, then add a loop or an animation in the Motion panel on the right. Or drag the round grip under the layer's artwork to move it, and turn on Auto-key to record the move as keyframes.
            </div>
          )}
          {width > 0 && <PlayheadLine scale={scale} />}
        </div>
      </div>
      {ease && (
        <Popover anchor={ease.anchor} onClose={() => setEase(null)}>
          <EasePicker ids={ease.ids} current={ease.ease} onClose={() => setEase(null)} />
        </Popover>
      )}
    </section>
  )
}

export function Timeline(): ReactNode {
  const open = useMotion((s) => s.open)
  return open ? <TimelinePanel /> : null
}
