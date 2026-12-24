// The boxes a graph's values are typed, dragged or picked in: on the nodes of
// the editor and on an object's geometry step in the 3D panel.

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import type { SceneLayer } from '../scene-layer'
import type { Kind } from './graph'

/** Where a value goes. A drag calls start, to (many times) and end; anything else calls set. */
export interface Sink {
  start: () => void
  to: (v: unknown) => void
  /** Null when it came back to where it was. */
  end: (v: unknown | null) => void
  set: (v: unknown) => void
}

export interface Range { min?: number; max?: number; step?: number }

const tidy = (v: number): string => String(Number(v.toFixed(Math.abs(v) >= 100 ? 1 : 3)))
const clampTo = (v: number, r: Range): number => Math.max(r.min ?? -Infinity, Math.min(r.max ?? Infinity, v))

/** The pointer's way along a drag, as a value: slow with Shift, a step at a time with Ctrl. */
export function scrub(e: ReactPointerEvent, from: number, r: Range & { whole?: boolean }, on: { start: () => void; to: (v: number) => void; end: (v: number | null) => void }): void {
  if (e.button !== 0) return
  e.preventDefault()
  e.stopPropagation()
  // With no range, a pixel is worth more the bigger the number is.
  const span = r.min !== undefined && r.max !== undefined ? Math.min(r.max - r.min, Math.max(Math.abs(from) * 4, r.whole ? 40 : 2, (r.step ?? 0) * 200)) : Math.max(Math.abs(from) * 2, r.whole ? 40 : 4)
  const step = r.step ?? (r.whole ? 1 : span > 200 ? 1 : span > 20 ? 0.1 : 0.01)
  let raw = from, last = e.clientX, next = from, started = false
  const move = (ev: PointerEvent): void => {
    raw += ((ev.clientX - last) / 220) * span * (ev.shiftKey ? 0.1 : 1)
    last = ev.clientX
    const s = ev.ctrlKey ? step * 10 : ev.shiftKey && !r.whole ? step / 10 : step
    const v = clampTo(Number((Math.round(raw / s) * s).toFixed(5)), r)
    if (v === next) return
    if (!started) {
      started = true
      on.start()
    }
    next = v
    on.to(v)
  }
  const up = (): void => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    if (started) on.end(next === from ? null : next)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}

/** A number box: type in it (sums like 360/8 work), or use the arrow keys. */
export function NumberBox({ value, range, whole, label, onSet }: { value: number; range: Range; whole?: boolean; label: string; onSet: (v: number) => void }): ReactNode {
  const [text, setText] = useState<string | null>(null)
  const done = (): void => {
    if (text === null) return
    const n = sum(text)
    setText(null)
    if (n !== null) {
      const v = clampTo(whole ? Math.round(n) : n, range)
      if (v !== value) onSet(v)
    }
  }
  return (
    <input
      type="text"
      inputMode="decimal"
      className="geo-num"
      aria-label={label}
      value={text ?? tidy(value)}
      onFocus={(e) => {
        setText(tidy(value))
        const el = e.target
        requestAnimationFrame(() => el.select())
      }}
      onChange={(e) => setText(e.target.value)}
      onBlur={done}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        else if (e.key === 'Escape') {
          setText(null)
          const el = e.target as HTMLInputElement
          requestAnimationFrame(() => el.blur())
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault()
          const by = (range.step ?? (whole ? 1 : Math.abs(value) >= 20 ? 1 : 0.1)) * (e.shiftKey ? 10 : 1) * (e.key === 'ArrowUp' ? 1 : -1)
          const v = clampTo(Number(((sum(text ?? '') ?? value) + by).toFixed(5)), range)
          setText(tidy(v))
          onSet(v)
        }
        e.stopPropagation()
      }}
    />
  )
}

/** A typed number, or a sum of them: + - * / and brackets. */
export function sum(text: string): number | null {
  const t = text.replace(/,/g, '.').replace(/[^0-9.+\-*/()e ]/gi, '').trim()
  let i = 0
  const skip = (): void => {
    while (t[i] === ' ') i++
  }
  const atom = (): number => {
    skip()
    if (t[i] === '-') return i++, -atom()
    if (t[i] === '+') return i++, atom()
    if (t[i] === '(') {
      i++
      const v = add()
      skip()
      if (t[i] !== ')') return NaN
      i++
      return v
    }
    const m = /^\d*\.?\d+(e[+-]?\d+)?|^\d+\.?/i.exec(t.slice(i))
    if (!m) return NaN
    i += m[0].length
    return Number(m[0])
  }
  const times = (): number => {
    let v = atom()
    for (skip(); t[i] === '*' || t[i] === '/'; skip()) v = t[i++] === '*' ? v * atom() : v / atom()
    return v
  }
  const add = (): number => {
    let v = times()
    for (skip(); t[i] === '+' || t[i] === '-'; skip()) v = t[i++] === '+' ? v + times() : v - times()
    return v
  }
  if (!t) return null
  const v = add()
  skip()
  return i === t.length && Number.isFinite(v) ? v : null
}

const AXES = ['X', 'Y', 'Z']

/** What a value of a kind is set with. The label is the caller's; a number's label can be dragged with `scrub`. */
export function ValueField({ kind, value, range = {}, label, on, scene, not }: { kind: Kind; value: unknown; range?: Range; label: string; on: Sink; scene: SceneLayer; not?: string }): ReactNode {
  if (kind === 'float' || kind === 'int') return <NumberBox value={Number(value) || 0} range={range} whole={kind === 'int'} label={label} onSet={on.set} />
  if (kind === 'bool') return <input type="checkbox" className="geo-check" aria-label={label} checked={!!value} onChange={(e) => on.set(e.target.checked)} />
  if (kind === 'color') return <ColorBox value={String(value ?? '#ffffff')} label={label} on={on} />
  if (kind === 'vector' || kind === 'rotation') {
    const v = Array.isArray(value) ? (value as number[]) : [Number(value) || 0, Number(value) || 0, Number(value) || 0]
    return (
      <span className="geo-vec">
        {AXES.map((a, i) => (
          <span key={a} className="geo-vec__one">
            <span className="geo-vec__axis" title={`Drag to change ${a}`} onPointerDown={(e) => scrub(e, v[i], range, { start: on.start, to: (n) => on.to(v.map((x, k) => (k === i ? n : x))), end: (n) => on.end(n === null ? null : v.map((x, k) => (k === i ? n : x))) })}>{a}</span>
            <NumberBox value={v[i]} range={range} label={`${label} ${a}`} onSet={(n) => on.set(v.map((x, k) => (k === i ? n : x)))} />
          </span>
        ))}
      </span>
    )
  }
  if (kind === 'object') {
    const id = String(value ?? '')
    const list = [...scene.objects.filter((o) => o.id !== not).map((o) => ({ id: o.id, name: o.name })), ...scene.groups.map((g) => ({ id: g.id, name: `${g.name} (group)` }))]
    return (
      <select className="geo-pick" aria-label={label} value={id} onChange={(e) => on.set(e.target.value)}>
        <option value="">None</option>
        {id && !list.some((x) => x.id === id) && <option value={id}>Missing</option>}
        {list.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
      </select>
    )
  }
  if (kind === 'string') return <TextBox value={String(value ?? '')} label={label} onSet={on.set} />
  return null
}

export function TextBox({ value, label, onSet, need }: { value: string; label: string; onSet: (v: string) => void; need?: boolean }): ReactNode {
  const [text, setText] = useState<string | null>(null)
  return (
    <input
      type="text"
      className="geo-text"
      aria-label={label}
      value={text ?? value}
      onFocus={() => setText(value)}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        if (text !== null && text !== value && (!need || text.trim())) onSet(need ? text.trim() : text)
        setText(null)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        else if (e.key === 'Escape') {
          setText(value)
          const el = e.target as HTMLInputElement
          requestAnimationFrame(() => el.blur())
        }
        e.stopPropagation()
      }}
    />
  )
}

/** A colour; while the picker is open the object follows, and closing it makes one undo step. */
export function ColorBox({ value, label, on }: { value: string; label: string; on: Sink }): ReactNode {
  const ref = useRef<HTMLInputElement>(null), going = useRef<string | null>(null), sink = useRef(on)
  sink.current = on
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const live = (): void => {
      if (going.current === null) sink.current.start()
      going.current = el.value
      sink.current.to(el.value)
    }
    const done = (): void => {
      if (going.current === null) return
      going.current = null
      sink.current.end(el.value)
    }
    // React's onChange is the browser's "input"; "change" comes once, when the picker closes.
    el.addEventListener('input', live)
    el.addEventListener('change', done)
    return () => {
      el.removeEventListener('input', live)
      el.removeEventListener('change', done)
    }
  }, [])
  useEffect(() => {
    if (ref.current && going.current === null) ref.current.value = value
  }, [value])
  return <input ref={ref} type="color" className="geo-color" aria-label={label} defaultValue={value} />
}

type Stop = { at: number; color: string }

/** A colour ramp: drag the marks, click the bar for another one, right-click a mark to take it out. */
export function StopsField({ stops, label, on }: { stops: Stop[]; label: string; on: Sink }): ReactNode {
  const bar = useRef<HTMLDivElement>(null)
  const sorted = [...stops].sort((a, b) => a.at - b.at)
  const at = (x: number): number => {
    const r = bar.current!.getBoundingClientRect()
    return Math.round(Math.max(0, Math.min(1, (x - r.left) / r.width)) * 200) / 200
  }
  const mix = (t: number): string => {
    const b = sorted.find((s) => s.at >= t) ?? sorted[sorted.length - 1], a = [...sorted].reverse().find((s) => s.at <= t) ?? sorted[0]
    const k = b.at > a.at ? (t - a.at) / (b.at - a.at) : 0, n = (c: string, i: number): number => parseInt(c.slice(1 + i * 2, 3 + i * 2), 16)
    return `#${[0, 1, 2].map((i) => Math.round(n(a.color, i) + (n(b.color, i) - n(a.color, i)) * k).toString(16).padStart(2, '0')).join('')}`
  }
  const drag = (e: ReactPointerEvent, i: number): void => {
    if (e.button !== 0) return
    e.stopPropagation()
    let next: Stop[] | null = null
    const x0 = e.clientX
    const move = (ev: PointerEvent): void => {
      if (!next && Math.abs(ev.clientX - x0) < 3) return
      if (!next) on.start()
      next = stops.map((s, k) => (k === i ? { ...s, at: at(ev.clientX) } : s))
      on.to(next)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (next) on.end([...next].sort((a, b) => a.at - b.at))
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  return (
    <div className="geo-stops" aria-label={label}>
      <div
        ref={bar}
        className="geo-stops__bar"
        title="Click to add a colour"
        style={{ background: `linear-gradient(90deg, ${sorted.map((s) => `${s.color} ${s.at * 100}%`).join(', ')})` }}
        onPointerDown={(e) => {
          if (e.button !== 0 || stops.length >= 16) return
          e.stopPropagation()
          const t = at(e.clientX)
          on.set([...stops, { at: t, color: mix(t) }].sort((a, b) => a.at - b.at))
        }}
      />
      {stops.map((s, i) => (
        <span
          key={i}
          className="geo-stops__mark"
          style={{ left: `${s.at * 100}%` }}
          title={`At ${Math.round(s.at * 100)}% · drag to move, right-click to remove`}
          onPointerDown={(e) => drag(e, i)}
          onContextMenu={(e) => {
            e.preventDefault()
            if (stops.length > 2) on.set(stops.filter((_, k) => k !== i))
          }}
        >
          <ColorBox value={s.color} label={`${label} ${i + 1}`} on={{ start: on.start, to: (c) => on.to(stops.map((x, k) => (k === i ? { ...x, color: String(c) } : x))), end: (c) => on.end(c === null ? null : stops.map((x, k) => (k === i ? { ...x, color: String(c) } : x))), set: () => undefined }} />
        </span>
      ))}
    </div>
  )
}

/** A curve from 0..1 to 0..1: drag its points, click the line for another one, right-click a point to take it out. */
export function CurveField({ points, label, on }: { points: [number, number][]; label: string; on: Sink }): ReactNode {
  const box = useRef<SVGSVGElement>(null)
  const list = [...points].sort((a, b) => a[0] - b[0])
  const at = (e: { clientX: number; clientY: number }): [number, number] => {
    const r = box.current!.getBoundingClientRect(), c = (v: number): number => Math.round(Math.max(0, Math.min(1, v)) * 200) / 200
    return [c((e.clientX - r.left) / r.width), c(1 - (e.clientY - r.top) / r.height)]
  }
  const drag = (e: ReactPointerEvent, i: number, from: [number, number][]): void => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    let next: [number, number][] | null = null
    const lo = i ? from[i - 1][0] + 0.005 : 0, hi = i < from.length - 1 ? from[i + 1][0] - 0.005 : 1
    const move = (ev: PointerEvent): void => {
      if (!next) on.start()
      const p = at(ev)
      next = from.map((q, k) => (k === i ? [Math.max(lo, Math.min(hi, p[0])), p[1]] : q))
      on.to(next)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (next) on.end(next)
      else if (from.length !== points.length) on.set(from)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const first = list[0], last = list[list.length - 1]
  const line = [[0, first[1]], ...list, [1, last[1]]].map(([x, y]) => `${x * 100},${(1 - y) * 100}`).join(' ')
  return (
    <svg
      ref={box}
      className="geo-curve"
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      aria-label={label}
      onPointerDown={(e) => {
        if (e.button !== 0 || list.length >= 24) return
        const p = at(e), next = [...list, p].sort((a, b) => a[0] - b[0])
        drag(e, next.indexOf(p), next)
      }}
    >
      <path d="M0 50H100M50 0V100" className="geo-curve__grid" />
      <polyline points={line} className="geo-curve__line" />
      {list.map((p, i) => (
        <ellipse
          key={i}
          cx={p[0] * 100}
          cy={(1 - p[1]) * 100}
          rx={2.4}
          ry={4.6}
          className="geo-curve__dot"
          onPointerDown={(e) => drag(e, i, list)}
          onContextMenu={(e) => {
            e.preventDefault()
            if (list.length > 2) on.set(list.filter((_, k) => k !== i))
          }}
        />
      ))}
    </svg>
  )
}
