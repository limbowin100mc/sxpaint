import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { allCommands, displayShortcut, runCommand, type Command } from '../engine/commands'

/** Scores how well `query` matches `text` (subsequence match, prefers word starts). */
function score(text: string, query: string): number {
  const t = text.toLowerCase(), q = query.toLowerCase().trim()
  if (!q) return 1
  if (t.includes(q)) return 100 - t.indexOf(q)
  let ti = 0, s = 0
  for (const ch of q) {
    const found = t.indexOf(ch, ti)
    if (found < 0) return 0
    s += found === 0 || t[found - 1] === ' ' ? 3 : 1
    ti = found + 1
  }
  return s
}

export function CommandPalette(): ReactNode {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const show = (): void => {
      setOpen(true)
      setQuery('')
      setActive(0)
    }
    window.addEventListener('sxpaint:palette', show)
    return () => window.removeEventListener('sxpaint:palette', show)
  }, [])

  useEffect(() => {
    if (open) requestAnimationFrame(() => input.current?.focus())
  }, [open])

  const results = useMemo(() => {
    if (!open) return []
    return allCommands()
      .filter((c) => !c.enabled || c.enabled())
      .map((c) => ({ c, s: score(`${c.group ?? ''} ${c.label}`, query) + score(c.label, query) * 2 }))
      .filter((r) => r.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 40)
      .map((r) => r.c)
  }, [open, query])

  if (!open) return null

  const run = (c: Command | undefined): void => {
    if (!c) return
    setOpen(false)
    runCommand(c.id)
  }

  return (
    <>
      <div className="scrim" style={{ background: 'transparent' }} onPointerDown={() => setOpen(false)} />
      <div className="palette" role="dialog" aria-label="Find a command">
        <input
          ref={input}
          className="palette__input"
          placeholder="Search commands, tools and filters"
          value={query}
          role="combobox"
          aria-expanded
          aria-controls="palette-list"
          onChange={(e) => {
            setQuery(e.target.value)
            setActive(0)
          }}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Escape') setOpen(false)
            else if (e.key === 'ArrowDown') setActive((a) => Math.min(results.length - 1, a + 1))
            else if (e.key === 'ArrowUp') setActive((a) => Math.max(0, a - 1))
            else if (e.key === 'Enter') run(results[active])
            else return
            e.preventDefault()
          }}
        />
        <div className="palette__list" id="palette-list" role="listbox">
          {results.length === 0 && <div className="palette__empty">No command matches "{query}". Try a tool name, like "brush".</div>}
          {results.map((c, i) => (
            <button
              key={c.id}
              type="button"
              role="option"
              aria-selected={i === active}
              className="menu__item"
              data-active={i === active}
              onPointerEnter={() => setActive(i)}
              onClick={() => run(c)}
            >
              <span className="menu__label">{c.label.replace('…', '')}</span>
              <span className="menu__shortcut" style={{ marginRight: 8 }}>{c.group}</span>
              {c.shortcut && <span className="kbd">{displayShortcut(c.shortcut)}</span>}
            </button>
          ))}
        </div>
      </div>
    </>
  )
}
