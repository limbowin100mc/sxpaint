import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Pipette, Plus } from 'lucide-react'
import { hsvToRgb, parseColor, rgbToHsv, sameColor, toCss, toHex, type HSV, type RGBA } from '../../engine/color'
import { editor } from '../../engine/editor'
import { ui, useUi } from '../../state/store'
import { IconButton, tooltip } from '../kit'

const PALETTE = [
  '#000000', '#464646', '#787878', '#b4b4b4', '#dcdcdc', '#ffffff', '#7a1f1f', '#c0392b', '#ff5a4e', '#ffb3a7',
  '#8a4b08', '#e67e22', '#ffb347', '#ffe08a', '#f1c40f', '#fff3a0', '#1e5631', '#27ae60', '#7bed9f', '#c8f7c5',
  '#0b5563', '#16a6b6', '#7fdbda', '#1b3a8c', '#2e6be6', '#8fb4ff', '#4b2a7b', '#8e44ad', '#d6a2e8', '#e84393'
].map((h) => parseColor(h)!)

/** Drag helper: calls `fn` with 0..1 coordinates inside `el` while the pointer is down. */
function useDrag(fn: (x: number, y: number) => void): (e: React.PointerEvent<HTMLElement>) => void {
  return (e) => {
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const update = (cx: number, cy: number): void => {
      const r = el.getBoundingClientRect()
      fn(Math.max(0, Math.min(1, (cx - r.left) / r.width)), Math.max(0, Math.min(1, (cy - r.top) / r.height)))
    }
    update(e.clientX, e.clientY)
    const move = (ev: PointerEvent): void => update(ev.clientX, ev.clientY)
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }
}

export function ColorPanel(): ReactNode {
  const primary = useUi((s) => s.primary)
  const secondary = useUi((s) => s.secondary)
  const recent = useUi((s) => s.recentColors)
  const custom = useUi((s) => s.customColors)
  const [target, setTarget] = useState<'primary' | 'secondary'>('primary')
  const color = target === 'primary' ? primary : secondary
  const setColor = (c: RGBA): void => (target === 'primary' ? ui().setPrimary(c) : ui().setSecondary(c))

  // Keep HSV locally so hue survives when saturation or value hits zero.
  const [hsv, setHsv] = useState<HSV>(() => rgbToHsv(color))
  const lastSet = useRef<RGBA>(color)
  useEffect(() => {
    if (!sameColor(color, lastSet.current)) {
      const next = rgbToHsv(color)
      setHsv((prev) => ({ h: next.s === 0 || next.v === 0 ? prev.h : next.h, s: next.v === 0 ? prev.s : next.s, v: next.v }))
      lastSet.current = color
    }
  }, [color])

  const apply = (next: HSV, alpha = color.a): void => {
    setHsv(next)
    const c = hsvToRgb(next, alpha)
    lastSet.current = c
    setColor(c)
  }

  const [hexText, setHexText] = useState<string | null>(null)
  // Saved colors first (newest first), then recently used ones.
  const mine = [...custom.slice(-10).reverse(), ...recent.filter((r) => !custom.some((c) => sameColor(c, r)))].slice(0, 10)
  const hue = toCss(hsvToRgb({ h: hsv.h, s: 1, v: 1 }))
  const opaque = { ...color, a: 1 }

  const pickSwatch = (c: RGBA, e: React.MouseEvent): void => {
    e.preventDefault()
    if (e.button === 2) ui().setSecondary(c)
    else setColor(c)
  }

  return (
    <div className="color-panel">
      <div
        className="sv-square"
        style={{ background: `linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, ${hue})` }}
        onPointerDown={useDrag((x, y) => apply({ h: hsv.h, s: x, v: 1 - y }))}
        role="slider"
        aria-label="Saturation and brightness"
        aria-valuetext={`saturation ${Math.round(hsv.s * 100)}%, brightness ${Math.round(hsv.v * 100)}%`}
        tabIndex={0}
        onKeyDown={(e) => {
          const d = e.shiftKey ? 0.1 : 0.02
          const map: Record<string, Partial<HSV>> = {
            ArrowLeft: { s: Math.max(0, hsv.s - d) }, ArrowRight: { s: Math.min(1, hsv.s + d) },
            ArrowUp: { v: Math.min(1, hsv.v + d) }, ArrowDown: { v: Math.max(0, hsv.v - d) }
          }
          if (map[e.key]) {
            e.preventDefault()
            apply({ ...hsv, ...map[e.key] })
          }
        }}
      >
        <div className="sv-square__thumb" style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: toCss(opaque) }} />
      </div>
      <div
        className="hue-strip"
        onPointerDown={useDrag((x) => apply({ ...hsv, h: Math.min(359.9, x * 360) }))}
        role="slider"
        aria-label="Hue"
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(hsv.h)}
        tabIndex={0}
        onKeyDown={(e) => {
          const d = e.shiftKey ? 15 : 3
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault()
            apply({ ...hsv, h: (hsv.h + (e.key === 'ArrowRight' ? d : -d) + 360) % 360 })
          }
        }}
      >
        <div className="hue-strip__thumb" style={{ left: `${(hsv.h / 360) * 100}%`, background: hue }} />
      </div>
      <div
        className="alpha-strip"
        onPointerDown={useDrag((x) => apply(hsv, Math.round(x * 100) / 100))}
        role="slider"
        aria-label="Opacity"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(color.a * 100)}
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault()
            apply(hsv, Math.max(0, Math.min(1, color.a + (e.key === 'ArrowRight' ? 0.05 : -0.05))))
          }
        }}
      >
        <div className="alpha-strip__fill" style={{ background: `linear-gradient(to right, transparent, ${toCss(opaque)})` }} />
        <div className="alpha-strip__thumb" style={{ left: `${color.a * 100}%`, background: toCss(color) }} />
      </div>

      <div className="color-row">
        <div className="color-chips">
          <button
            type="button"
            className="color-chip color-chip--back"
            data-editing={target === 'secondary'}
            style={{ background: toCss(secondary) }}
            onClick={() => setTarget('secondary')}
            {...tooltip('Secondary color: edit it here, or right-click to paint with it')}
          />
          <button
            type="button"
            className="color-chip color-chip--front"
            data-editing={target === 'primary'}
            style={{ background: toCss(primary) }}
            onClick={() => setTarget('primary')}
            {...tooltip('Primary color')}
          />
        </div>
        <input
          className="hex-input"
          aria-label={`${target === 'primary' ? 'Primary' : 'Secondary'} color hex`}
          value={hexText ?? toHex(color, true)}
          onFocus={(e) => {
            setHexText(toHex(color, true))
            requestAnimationFrame(() => e.target.select())
          }}
          onChange={(e) => {
            setHexText(e.target.value)
            const c = parseColor(e.target.value)
            if (c) {
              lastSet.current = { ...c, r: -1 }
              setColor(c)
            }
          }}
          onBlur={() => setHexText(null)}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter' || e.key === 'Escape') (e.target as HTMLInputElement).blur()
          }}
        />
        <span className="num" style={{ color: 'var(--ink-3)', width: 34, textAlign: 'right' }}>
          {Math.round(color.a * 100)}%
        </span>
        <IconButton label="Pick a color from the canvas" shortcut="I" onClick={() => editor.setTool('picker')}>
          <Pipette size={15} />
        </IconButton>
      </div>

      <div className="swatches" role="list" aria-label="Palette">
        {PALETTE.map((c, i) => (
          <button
            key={i}
            type="button"
            role="listitem"
            className="swatch"
            style={{ background: toCss(c) }}
            aria-label={toHex(c)}
            onClick={(e) => pickSwatch(c, e)}
            onContextMenu={(e) => pickSwatch(c, e)}
          />
        ))}
      </div>

      <div className="swatches__label">
        <span>Your colors</span>
        <IconButton small label="Add the current color" onClick={() => ui().addCustomColor(color)}>
          <Plus size={14} />
        </IconButton>
      </div>
      <div className="swatches" role="list" aria-label="Your colors and recent colors">
        {Array.from({ length: 10 }, (_, i) => {
          const sw = mine[i]
          return sw ? (
            <button
              key={i}
              type="button"
              role="listitem"
              className="swatch"
              style={{ background: toCss(sw) }}
              aria-label={toHex(sw, true)}
              onClick={(e) => pickSwatch(sw, e)}
              onContextMenu={(e) => pickSwatch(sw, e)}
            />
          ) : (
            <span key={i} className="swatch swatch--empty" aria-hidden />
          )
        })}
      </div>
    </div>
  )
}
