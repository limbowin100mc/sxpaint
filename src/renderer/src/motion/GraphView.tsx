// The graph editor: the active layer's keyframed channels as value curves over
// time. Keys drag in time and value; each eased segment shows its two bezier
// handles, which reshape the easing (a custom curve is stored on the key the
// segment starts from, as everywhere else in Motion).

import { useRef, useState, type ReactNode } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { editor } from '../engine/editor'
import { IconButton } from '../ui/kit'
import { bezierId, parseBezier } from './easing'
import { formatChannel, sampleTrack, type Keyframe, type Tracks } from './model'
import * as M from './motion'

const PAD = 14
const COLORS = ['#c8553d', '#3f7cac', '#5b8c5a', '#b5838d', '#c9a227', '#6d597a', '#2a9d8f', '#8d6346']

interface Scale {
  w: number
  dur: number
  x(t: number): number
  t(x: number): number
}

interface Curve {
  key: string
  label: string
  color: string
  keys: Keyframe[]
  lo: number
  hi: number
}

/** The lowest and highest value a track reaches, overshooting eases included. */
function rangeOf(keys: Keyframe[]): [number, number] {
  let lo = Infinity, hi = -Infinity
  const first = keys[0].t, last = keys[keys.length - 1].t
  const n = Math.max(2, Math.min(400, keys.length * 24))
  for (let i = 0; i <= n; i++) {
    const v = sampleTrack(keys, first + ((last - first) * i) / n)
    lo = Math.min(lo, v)
    hi = Math.max(hi, v)
  }
  for (const k of keys) {
    lo = Math.min(lo, k.v)
    hi = Math.max(hi, k.v)
  }
  if (hi - lo < 1e-6) {
    const d = Math.max(1, Math.abs(hi) * 0.1)
    return [lo - d, hi + d]
  }
  const pad = (hi - lo) * 0.08
  return [lo - pad, hi + pad]
}

export function channelsOf(tracks: Tracks | undefined): string[] {
  return Object.keys(tracks ?? {}).filter((k) => (tracks?.[k]?.length ?? 0) > 0)
}

export function GraphView({ scale, height }: { scale: Scale; height: number }): ReactNode {
  M.useMotion((s) => s.rev)
  const selected = M.useMotion((s) => s.selected)
  const hidden = M.useMotion((s) => s.graphHidden)
  const [hover, setHover] = useState<string | null>(null)
  const svg = useRef<SVGSVGElement | null>(null)
  const layer = editor.layers.find((l) => l.id === editor.activeId) ?? null
  const tracks = layer?.motion?.tracks
  const all = channelsOf(tracks)
  const hideKey = (k: string): string => `${layer?.id}:${k}`
  const curves: Curve[] = all.map((key, i) => {
    const keys = tracks![key]!
    const [lo, hi] = rangeOf(keys)
    return { key, label: M.channelInfo(layer, key).label, color: COLORS[i % COLORS.length], keys, lo, hi }
  })
  const shown = curves.filter((c) => !hidden[hideKey(c.key)])
  // One curve shows its own values; several are each fitted to the height (Blender's Normalize).
  const single = shown.length === 1
  const plotH = Math.max(40, height)
  const top = 10, bottom = plotH - 10
  const y = (c: Curve, v: number): number => bottom - ((v - c.lo) / (c.hi - c.lo)) * (bottom - top)
  const vOf = (c: Curve, py: number): number => c.lo + ((bottom - py) / (bottom - top)) * (c.hi - c.lo)
  const local = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const r = svg.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  const keyDown = (e: React.PointerEvent, k: Keyframe): void => {
    e.stopPropagation()
    if (e.button === 2) return
    // Shift adds the key to the picked ones (a drag with Shift held keeps to time or value).
    const sel = M.useMotion.getState().selected
    if (e.shiftKey && !sel.includes(k.id)) M.selectKeys([k.id], true)
    else if (!e.shiftKey && !sel.includes(k.id)) M.selectKeys([k.id])
    const ids = M.useMotion.getState().selected
    const el = e.currentTarget as SVGElement
    el.setPointerCapture(e.pointerId)
    const start = local(e)
    const ranges = new Map(curves.map((x) => [x.key, x.hi - x.lo]))
    let dragging = false
    const move = (ev: PointerEvent): void => {
      const p = local(ev)
      let dx = p.x - start.x, dy = p.y - start.y
      if (!dragging && Math.hypot(dx, dy) > 3) {
        dragging = true
        M.pause()
        M.startGraphDrag(ids)
      }
      if (!dragging) return
      // Shift keeps the move to time or to value, whichever is bigger.
      if (ev.shiftKey) {
        if (Math.abs(dx) > Math.abs(dy)) dy = 0
        else dx = 0
      }
      const dt = (dx / Math.max(1, scale.w - PAD * 2)) * scale.dur
      M.dragGraph(dt, (ch) => (-dy / Math.max(1, bottom - top)) * (ranges.get(ch) ?? 1))
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      if (dragging) M.endGraphDrag()
      else {
        M.pause()
        M.setTime(k.t)
      }
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }

  /** Drags one bezier handle of the segment a→b: which = 1 near a, 2 near b. */
  const handleDown = (e: React.PointerEvent, c: Curve, a: Keyframe, b: Keyframe, which: 1 | 2): void => {
    e.stopPropagation()
    const el = e.currentTarget as SVGElement
    el.setPointerCapture(e.pointerId)
    M.pause()
    const span = Math.max(1e-6, b.t - a.t)
    const move = (ev: PointerEvent): void => {
      const p = local(ev)
      const t = scale.t(p.x)
      const v = vOf(c, p.y)
      const bz = parseBezier(a.ease) ?? [0.33, 0, 0.67, 1]
      const fx = Math.min(1, Math.max(0, (t - a.t) / span))
      const fy = Math.abs(b.v - a.v) > 1e-9 ? (v - a.v) / (b.v - a.v) : which === 1 ? bz[1] : bz[3]
      const next: [number, number, number, number] = which === 1 ? [fx, fy, bz[2], bz[3]] : [bz[0], bz[1], fx, fy]
      M.setEase([a.id], bezierId(next), true)
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      M.commit()
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }

  const ticks = single
    ? (() => {
        const c = shown[0]
        const out: { y: number; label: string }[] = []
        for (let i = 0; i <= 4; i++) {
          const v = c.lo + ((c.hi - c.lo) * i) / 4
          out.push({ y: y(c, v), label: formatChannel(M.channelInfo(layer, c.key), v) })
        }
        return out
      })()
    : [0, 0.25, 0.5, 0.75, 1].map((f) => ({ y: bottom - f * (bottom - top), label: '' }))

  return (
    <>
      <div className="mo-graph__list" style={{ height: plotH }}>
        {!layer && <span className="mo-graph__note">Pick a layer to see its curves.</span>}
        {layer && !curves.length && <span className="mo-graph__note">{layer.name} has no keyframes yet.</span>}
        {curves.map((c) => {
          const off = !!hidden[hideKey(c.key)]
          return (
            <div key={c.key} className="mo-graph__row" data-off={off} data-hover={hover === c.key} onPointerEnter={() => setHover(c.key)} onPointerLeave={() => setHover(null)}>
              <span className="mo-graph__swatch" style={{ background: c.color }} aria-hidden />
              <button type="button" className="mo-graph__name" onClick={() => M.selectKeys(c.keys.map((k) => k.id))} title="Select this curve's keyframes">
                {c.label}
              </button>
              <IconButton
                small
                label={off ? 'Show this curve' : 'Hide this curve'}
                onClick={() => M.useMotion.setState((s) => ({ graphHidden: { ...s.graphHidden, [hideKey(c.key)]: !off } }))}
              >
                {off ? <EyeOff size={13} /> : <Eye size={13} />}
              </IconButton>
            </div>
          )
        })}
      </div>
      <div className="mo-graph__plot" style={{ height: plotH }}>
        <svg
          ref={svg}
          className="mo-graph__svg"
          width={scale.w}
          height={plotH}
          aria-label="Animation curves"
          onPointerDown={(e) => {
            if (e.target === svg.current) M.selectKeys([])
          }}
        >
          {ticks.map((tk, i) => (
            <g key={i}>
              <line x1={0} x2={scale.w} y1={tk.y} y2={tk.y} className="mo-graph__tick" />
              {tk.label && (
                <text x={4} y={tk.y - 3} className="mo-graph__ticklabel">
                  {tk.label}
                </text>
              )}
            </g>
          ))}
          {shown.map((c) => {
            const pts: string[] = []
            const t0 = c.keys[0].t, t1 = c.keys[c.keys.length - 1].t
            // Flat before the first key and after the last, as Motion holds them.
            pts.push(`${PAD},${y(c, c.keys[0].v)}`)
            const n = Math.max(2, Math.round((scale.x(t1) - scale.x(t0)) / 2))
            for (let i = 0; i <= n; i++) {
              const t = t0 + ((t1 - t0) * i) / n
              pts.push(`${scale.x(t).toFixed(1)},${y(c, sampleTrack(c.keys, t)).toFixed(1)}`)
            }
            pts.push(`${scale.w - PAD},${y(c, c.keys[c.keys.length - 1].v)}`)
            const active = hover === c.key
            return (
              <g key={c.key} data-channel={c.key}>
                <polyline points={pts.join(' ')} fill="none" stroke={c.color} strokeWidth={active ? 2.5 : 1.6} className="mo-graph__curve" />
                {c.keys.slice(0, -1).map((a, i) => {
                  const b = c.keys[i + 1]
                  const bz = parseBezier(a.ease)
                  if (!bz || a.ease === 'linear') return null
                  if (!selected.includes(a.id) && !selected.includes(b.id)) return null
                  const span = b.t - a.t
                  const h1 = { x: scale.x(a.t + bz[0] * span), y: y(c, a.v + bz[1] * (b.v - a.v)) }
                  const h2 = { x: scale.x(a.t + bz[2] * span), y: y(c, a.v + bz[3] * (b.v - a.v)) }
                  return (
                    <g key={a.id} className="mo-graph__handles">
                      <line x1={scale.x(a.t)} y1={y(c, a.v)} x2={h1.x} y2={h1.y} />
                      <line x1={scale.x(b.t)} y1={y(c, b.v)} x2={h2.x} y2={h2.y} />
                      <circle cx={h1.x} cy={h1.y} r={4} className="mo-graph__handle" data-key={a.id} data-which="1" onPointerDown={(e) => handleDown(e, c, a, b, 1)} />
                      <circle cx={h2.x} cy={h2.y} r={4} className="mo-graph__handle" data-key={a.id} data-which="2" onPointerDown={(e) => handleDown(e, c, a, b, 2)} />
                    </g>
                  )
                })}
                {c.keys.map((k) => (
                  <circle
                    key={k.id}
                    cx={scale.x(k.t)}
                    cy={y(c, k.v)}
                    r={5}
                    className="mo-graph__key"
                    data-selected={selected.includes(k.id)}
                    data-key={k.id}
                    style={{ stroke: c.color }}
                    onPointerDown={(e) => keyDown(e, k)}
                  >
                    <title>{`${c.label}: ${formatChannel(M.channelInfo(layer, c.key), k.v)} at ${k.t.toFixed(2)} s`}</title>
                  </circle>
                ))}
              </g>
            )
          })}
        </svg>
      </div>
    </>
  )
}
