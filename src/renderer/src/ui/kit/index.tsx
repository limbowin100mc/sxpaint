import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type ReactNode, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { displayShortcut } from '../../engine/commands'

// ── Tooltip ───────────────────────────────────────────────────────────────

interface TipState {
  text: string
  shortcut?: string
  x: number
  y: number
  side: 'bottom' | 'right' | 'top'
}

let showTip: ((t: TipState | null) => void) | null = null
let tipTimer: number | null = null
let tipWarm = false

export function TooltipHost(): ReactNode {
  const [tip, setTip] = useState<TipState | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useEffect(() => {
    showTip = setTip
    return () => {
      showTip = null
    }
  }, [])
  useLayoutEffect(() => {
    if (!tip || !ref.current) return setPos(null)
    const r = ref.current.getBoundingClientRect()
    let left = tip.x, top = tip.y
    if (tip.side === 'bottom') left -= r.width / 2
    if (tip.side === 'top') {
      left -= r.width / 2
      top -= r.height
    }
    if (tip.side === 'right') top -= r.height / 2
    left = Math.max(6, Math.min(window.innerWidth - r.width - 6, left))
    top = Math.max(6, Math.min(window.innerHeight - r.height - 6, top))
    setPos({ left, top })
  }, [tip])
  if (!tip) return null
  return createPortal(
    <div
      ref={ref}
      className="tooltip"
      role="tooltip"
      style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
    >
      <span>{tip.text}</span>
      {tip.shortcut && <span className="kbd">{displayShortcut(tip.shortcut)}</span>}
    </div>,
    document.body
  )
}

/** Props that attach a tooltip to any element. */
export function tooltip(text: string, shortcut?: string, side: TipState['side'] = 'bottom') {
  return {
    'aria-label': text,
    onPointerEnter: (e: React.PointerEvent<HTMLElement>) => {
      const r = e.currentTarget.getBoundingClientRect()
      const at =
        side === 'right' ? { x: r.right + 8, y: r.top + r.height / 2 }
        : side === 'top' ? { x: r.left + r.width / 2, y: r.top - 8 }
        : { x: r.left + r.width / 2, y: r.bottom + 8 }
      if (tipTimer) clearTimeout(tipTimer)
      tipTimer = window.setTimeout(() => {
        tipWarm = true
        showTip?.({ text, shortcut, side, ...at })
      }, tipWarm ? 60 : 480)
    },
    onPointerLeave: () => {
      if (tipTimer) clearTimeout(tipTimer)
      showTip?.(null)
      tipTimer = window.setTimeout(() => (tipWarm = false), 400)
    },
    onPointerDown: () => {
      if (tipTimer) clearTimeout(tipTimer)
      showTip?.(null)
    }
  }
}

// ── Buttons ───────────────────────────────────────────────────────────────

interface IconButtonProps {
  label: string
  shortcut?: string
  onClick?: () => void
  pressed?: boolean
  disabled?: boolean
  small?: boolean
  side?: TipState['side']
  children: ReactNode
  className?: string
}

export function IconButton({ label, shortcut, onClick, pressed, disabled, small, side, children, className }: IconButtonProps): ReactNode {
  return (
    <button
      type="button"
      className={`icon-btn${small ? ' icon-btn--sm' : ''}${className ? ` ${className}` : ''}`}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={pressed}
      {...tooltip(label, shortcut, side)}
    >
      {children}
    </button>
  )
}

// ── Segmented control ─────────────────────────────────────────────────────

interface SegmentOption<T extends string> {
  value: T
  label: string
  icon?: ReactNode
  shortcut?: string
}

export function Segmented<T extends string>({
  value, options, onChange, iconsOnly, ariaLabel
}: {
  value: T
  options: SegmentOption<T>[]
  onChange: (v: T) => void
  iconsOnly?: boolean
  ariaLabel: string
}): ReactNode {
  return (
    <div className={`segmented${iconsOnly ? ' segmented--icons' : ''}`} role="group" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className="segmented__opt"
          aria-pressed={o.value === value}
          onClick={() => onChange(o.value)}
          {...(iconsOnly ? tooltip(o.label, o.shortcut) : { 'aria-label': o.label })}
        >
          {o.icon}
          {!iconsOnly && o.label}
        </button>
      ))}
    </div>
  )
}

// ── Slider with scrubbable label and editable value ───────────────────────

interface SliderProps {
  label: string
  value: number
  min: number
  max: number
  step?: number
  /** Display transform, e.g. 0..1 → 0..100%. */
  scale?: number
  unit?: string
  /** Use a curve that gives more resolution at the low end (brush size). */
  curve?: boolean
  block?: boolean
  onChange: (v: number) => void
  onCommit?: () => void
}

export function Slider({ label, value, min, max, step = 1, scale = 1, unit = '', curve, block, onChange, onCommit }: SliderProps): ReactNode {
  const track = useRef<HTMLDivElement>(null)
  const [text, setText] = useState<string | null>(null)
  const toT = (v: number): number => {
    const t = (v - min) / (max - min || 1)
    return curve ? Math.sqrt(Math.max(0, t)) : t
  }
  const fromT = (t: number): number => {
    const k = curve ? t * t : t
    const raw = min + k * (max - min)
    return Math.max(min, Math.min(max, Math.round(raw / step) * step))
  }
  const t = Math.max(0, Math.min(1, toT(value)))

  const drag = (e: React.PointerEvent<HTMLDivElement>): void => {
    const el = track.current
    if (!el) return
    el.setPointerCapture(e.pointerId)
    const update = (cx: number): void => {
      const r = el.getBoundingClientRect()
      onChange(fromT(Math.max(0, Math.min(1, (cx - r.left) / r.width))))
    }
    update(e.clientX)
    const move = (ev: PointerEvent): void => update(ev.clientX)
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      onCommit?.()
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }

  // Dragging the label scrubs the value, like in pro design tools.
  const scrub = (e: React.PointerEvent<HTMLSpanElement>): void => {
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const startX = e.clientX, startV = value
    const move = (ev: PointerEvent): void => {
      const span = max - min
      const delta = ((ev.clientX - startX) / 300) * span * (ev.shiftKey ? 0.2 : 1)
      onChange(Math.max(min, Math.min(max, Math.round((startV + delta) / step) * step)))
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      onCommit?.()
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }

  const key = (e: ReactKeyboardEvent): void => {
    const big = e.shiftKey ? 10 : 1
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') onChange(Math.min(max, value + step * big))
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') onChange(Math.max(min, value - step * big))
    else return
    e.preventDefault()
  }

  const shown = +(value * scale).toFixed(step * scale < 1 ? 1 : 0)
  const commitText = (): void => {
    if (text === null) return
    const n = parseFloat(text)
    if (!Number.isNaN(n)) onChange(Math.max(min, Math.min(max, n / scale)))
    setText(null)
    onCommit?.()
  }

  return (
    <div className={`slider${block ? ' slider--block' : ''}`}>
      <span className="slider__label" onPointerDown={scrub}>
        {label}
      </span>
      <div
        ref={track}
        className="slider__track"
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={min * scale}
        aria-valuemax={max * scale}
        aria-valuenow={shown}
        onPointerDown={drag}
        onKeyDown={key}
      >
        <div className="slider__rail" />
        <div className="slider__fill" style={{ width: `${t * 100}%` }} />
        <div className="slider__thumb" style={{ left: `${t * 100}%` }} />
      </div>
      <input
        className="slider__value"
        aria-label={`${label} value`}
        value={text ?? `${shown}${unit}`}
        onFocus={(e) => {
          setText(String(shown))
          requestAnimationFrame(() => e.target.select())
        }}
        onChange={(e) => setText(e.target.value)}
        onBlur={commitText}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          if (e.key === 'Escape') {
            setText(null)
            ;(e.target as HTMLInputElement).blur()
          }
          e.stopPropagation()
        }}
      />
    </div>
  )
}

// ── Toggle ────────────────────────────────────────────────────────────────

export function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }): ReactNode {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  )
}

// ── Select (native, styled) ───────────────────────────────────────────────

export function Select<T extends string>({
  value, options, onChange, label, small, style
}: {
  value: T
  options: { value: T; label: string }[]
  onChange: (v: T) => void
  label: string
  small?: boolean
  style?: CSSProperties
}): ReactNode {
  return (
    <select
      className={`select${small ? ' select--sm' : ''}`}
      aria-label={label}
      value={value}
      style={style}
      onChange={(e) => onChange(e.target.value as T)}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}

// ── Dialog ────────────────────────────────────────────────────────────────

export function Dialog({
  title, lede, children, footer, onClose, wide, footerNote
}: {
  title: string
  lede?: ReactNode
  children: ReactNode
  footer?: ReactNode
  footerNote?: ReactNode
  onClose: () => void
  wide?: boolean
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null
    const el = ref.current
    // querySelector returns the first match in document order, so try each
    // preference separately (otherwise the header's close button always wins).
    const first = ['[data-autofocus]', 'input, select, textarea', '.dialog__footer .btn--primary']
      .map((sel) => el?.querySelector<HTMLElement>(sel))
      .find(Boolean)
    // With nothing to type into, focus the dialog itself so Esc and Tab work
    // without a focus ring landing on the close button.
    ;(first ?? el)?.focus()
    return () => prev?.focus?.()
  }, [])
  const onKey = (e: ReactKeyboardEvent): void => {
    e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    }
    if (e.key === 'Tab' && ref.current) {
      const items = [...ref.current.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex="0"]')].filter((n) => !n.hasAttribute('disabled'))
      if (items.length === 0) return
      const i = items.indexOf(document.activeElement as HTMLElement)
      if (e.shiftKey && i <= 0) {
        e.preventDefault()
        items[items.length - 1].focus()
      } else if (!e.shiftKey && i === items.length - 1) {
        e.preventDefault()
        items[0].focus()
      }
    }
  }
  return createPortal(
    <div className="scrim" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} className={`dialog${wide ? ' dialog--wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onKeyDown={onKey}>
        <div className="dialog__header">
          <h2 className="dialog__title">
            {title}
            {lede && <p className="dialog__lede">{lede}</p>}
          </h2>
          <IconButton label="Close" onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
        <div className="dialog__body">{children}</div>
        {footer && (
          <div className="dialog__footer">
            {footerNote && <span className="dialog__footer-note">{footerNote}</span>}
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}

// ── Popover anchored to an element ────────────────────────────────────────

export function usePopover(): {
  open: boolean
  anchor: React.RefObject<HTMLButtonElement | null>
  toggle: () => void
  close: () => void
} {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const toggle = useCallback(() => setOpen((o) => !o), [])
  const close = useCallback(() => setOpen(false), [])
  return { open, anchor, toggle, close }
}

export function Popover({
  anchor, onClose, children, width
}: {
  anchor: React.RefObject<HTMLElement | null>
  onClose: () => void
  children: ReactNode
  width?: number
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: -9999, top: -9999 })
  useLayoutEffect(() => {
    const a = anchor.current?.getBoundingClientRect()
    const p = ref.current?.getBoundingClientRect()
    if (!a || !p) return
    setPos({
      left: Math.max(8, Math.min(window.innerWidth - p.width - 8, a.left)),
      top: Math.min(window.innerHeight - p.height - 8, a.bottom + 6)
    })
  }, [anchor])
  useEffect(() => {
    const down = (e: PointerEvent): void => {
      const t = e.target as Node
      if (ref.current?.contains(t) || anchor.current?.contains(t)) return
      onClose()
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('keydown', key, true)
    }
  }, [anchor, onClose])
  return createPortal(
    <div ref={ref} className="popover" style={{ ...pos, width }}>
      {children}
    </div>,
    document.body
  )
}
