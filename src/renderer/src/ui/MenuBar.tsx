import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronRight } from 'lucide-react'
import { displayShortcut, getCommand, runCommand } from '../engine/commands'
import { baseName } from '../engine/io'
import { openDocument } from '../app/commands'
import { MENUS, type MenuEntry } from '../app/menus'

interface Row {
  key: string
  label: string
  shortcut?: string
  checked?: boolean
  disabled?: boolean
  submenu?: MenuEntry[]
  recent?: boolean
  run?: () => void
  separator?: boolean
}

function rowsFor(items: MenuEntry[], recent: string[]): Row[] {
  const rows: Row[] = []
  items.forEach((item, i) => {
    if (item === '-') {
      if (rows.length && !rows[rows.length - 1].separator) rows.push({ key: `sep${i}`, label: '', separator: true })
      return
    }
    if (typeof item === 'string') {
      const c = getCommand(item)
      if (!c) return
      rows.push({
        key: c.id,
        label: c.label,
        shortcut: c.shortcut,
        checked: c.checked?.(),
        disabled: c.enabled ? !c.enabled() : false,
        run: () => runCommand(c.id)
      })
      return
    }
    if ('recent' in item) {
      rows.push({ key: 'recent', label: item.label, recent: true, disabled: recent.length === 0 })
      return
    }
    rows.push({ key: item.label, label: item.label, submenu: item.submenu })
  })
  while (rows.length && rows[rows.length - 1].separator) rows.pop()
  return rows
}

function MenuList({
  items, paths, x, y, onClose, recent, depth = 0, alignRight
}: {
  items: MenuEntry[]
  /** When set, the list shows these file paths (Open recent). */
  paths?: string[]
  x: number
  y: number
  onClose: () => void
  recent: string[]
  depth?: number
  alignRight?: number
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(-1)
  const [sub, setSub] = useState<{ index: number; x: number; y: number; right: number } | null>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  const rows: Row[] = paths
    ? paths.map((p) => ({ key: p, label: baseName(p), run: () => void openDocument(p) }))
    : rowsFor(items, recent)

  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect()
    if (!r) return
    let left = x, top = y
    if (left + r.width > window.innerWidth - 6) left = alignRight !== undefined ? alignRight - r.width : window.innerWidth - r.width - 6
    if (top + r.height > window.innerHeight - 6) top = Math.max(6, window.innerHeight - r.height - 6)
    setPos({ left, top })
  }, [x, y, alignRight])

  useEffect(() => {
    if (depth === 0) ref.current?.focus()
  }, [depth])

  const openSub = (i: number, el: HTMLElement): void => {
    const r = el.getBoundingClientRect()
    setSub({ index: i, x: r.right + 2, y: r.top - 5, right: r.left - 2 })
  }

  const activate = (i: number, el?: HTMLElement): void => {
    const row = rows[i]
    if (!row || row.disabled || row.separator) return
    if (row.submenu || row.recent) {
      if (el) openSub(i, el)
      return
    }
    onClose()
    row.run?.()
  }

  const onKey = (e: React.KeyboardEvent): void => {
    const move = (dir: number): void => {
      let i = active
      for (let n = 0; n < rows.length; n++) {
        i = (i + dir + rows.length) % rows.length
        if (!rows[i].separator && !rows[i].disabled) break
      }
      setActive(i)
    }
    if (e.key === 'ArrowDown') move(1)
    else if (e.key === 'ArrowUp') move(-1)
    else if (e.key === 'Enter' || e.key === ' ') {
      const el = ref.current?.querySelectorAll<HTMLElement>('.menu__item')[active]
      activate(active, el)
    } else if (e.key === 'ArrowRight' && (rows[active]?.submenu || rows[active]?.recent)) {
      const el = ref.current?.querySelectorAll<HTMLElement>('.menu__item')[active]
      if (el) openSub(active, el)
    } else if (e.key === 'Escape' || (e.key === 'ArrowLeft' && depth > 0)) {
      if (depth > 0) onClose()
      else return
    } else return
    e.preventDefault()
    e.stopPropagation()
  }

  let itemIndex = -1
  return (
    <div ref={ref} className="menu" role="menu" tabIndex={-1} style={pos} onKeyDown={onKey} data-depth={depth}>
      {rows.map((row, i) => {
        if (row.separator) return <div key={row.key} className="menu__sep" role="separator" />
        itemIndex++
        return (
          <button
            key={row.key}
            type="button"
            role="menuitem"
            className="menu__item"
            disabled={row.disabled}
            data-active={i === active || sub?.index === i}
            onPointerEnter={(e) => {
              setActive(i)
              if (row.submenu || row.recent) openSub(i, e.currentTarget)
              else setSub(null)
            }}
            onClick={(e) => activate(i, e.currentTarget)}
            data-index={itemIndex}
          >
            <span className="menu__check">{row.checked && <Check size={13} strokeWidth={2.5} />}</span>
            <span className="menu__label">{row.label}</span>
            {row.shortcut && <span className="menu__shortcut">{displayShortcut(row.shortcut)}</span>}
            {(row.submenu || row.recent) && <ChevronRight size={14} className="menu__shortcut" />}
          </button>
        )
      })}
      {sub && (
        <MenuList
          items={rows[sub.index].submenu ?? []}
          paths={rows[sub.index].recent ? recent : undefined}
          x={sub.x}
          y={sub.y}
          alignRight={sub.right}
          depth={depth + 1}
          recent={recent}
          onClose={() => {
            setSub(null)
            if (depth === 0) onClose()
          }}
        />
      )}
    </div>
  )
}

export function MenuBar(): ReactNode {
  const [open, setOpen] = useState<number | null>(null)
  const [recent, setRecent] = useState<string[]>([])
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const bar = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (open === null) return
    void window.sxpaint?.getRecentFiles().then(setRecent)
    const down = (e: PointerEvent): void => {
      const t = e.target as HTMLElement
      if (t.closest('.menu') || bar.current?.contains(t)) return
      setOpen(null)
    }
    const key = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(null)
      if (e.key === 'ArrowRight' && !(e.target as HTMLElement).closest('.menu[data-depth="1"]')) {
        setOpen((o) => (o === null ? o : (o + 1) % MENUS.length))
      }
      if (e.key === 'ArrowLeft' && !(e.target as HTMLElement).closest('.menu[data-depth="1"]')) {
        setOpen((o) => (o === null ? o : (o - 1 + MENUS.length) % MENUS.length))
      }
    }
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('keydown', key)
    }
  }, [open])

  // Alt alone focuses the menu bar, as in native Windows apps.
  useEffect(() => {
    let altAlone = false
    const down = (e: KeyboardEvent): void => {
      altAlone = e.key === 'Alt'
    }
    const up = (e: KeyboardEvent): void => {
      if (e.key === 'Alt' && altAlone) {
        e.preventDefault()
        setOpen((o) => (o === null ? 0 : null))
      }
      altAlone = false
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [])

  const btnRect = open !== null ? buttons.current[open]?.getBoundingClientRect() : null

  return (
    <div className="menubar" ref={bar} role="menubar">
      {MENUS.map((m, i) => (
        <button
          key={m.label}
          ref={(el) => {
            buttons.current[i] = el
          }}
          type="button"
          className="menubar__item"
          data-open={open === i}
          aria-haspopup="menu"
          aria-expanded={open === i}
          onPointerDown={(e) => {
            e.preventDefault()
            setOpen(open === i ? null : i)
          }}
          onPointerEnter={() => open !== null && setOpen(i)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
              e.preventDefault()
              setOpen(i)
            }
          }}
        >
          {m.label}
        </button>
      ))}
      {open !== null && btnRect &&
        createPortal(
          <MenuList key={open} items={MENUS[open].items} x={btnRect.left} y={btnRect.bottom + 4} recent={recent} onClose={() => setOpen(null)} />,
          document.body
        )}
    </div>
  )
}
