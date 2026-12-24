// The list new nodes are picked from: by group, or by typing. Opened from a
// wire dropped in the open, it shows only what the wire fits.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { allShapes, fits, inputsOf, kindOf, outputsOf, valuesOf, type GeoGraph, type GeoGroup, type GeoNode, type Kind, type Values } from './graph'
import { LIBRARY } from './library'

/** The loose end of a wire: `out` when it comes from an output. */
export interface Loose { node: string; socket: string; out: boolean; kind: Kind }
export interface Pick { type: string; label: string; values?: Values; ready?: string; socket?: string; fresh?: boolean }

interface Item extends Pick { note: string; group: string; words: string }

const GROUP_ORDER = ['Geometry', 'Shapes', 'Curves', 'Points', 'Copies', 'Change curves', 'Model a mesh', 'Materials', 'Parts of the geometry', 'Look things up', 'Stored values', 'Maths', 'Vectors and turns', 'Patterns', 'Colours', 'Choices', 'Text', 'Inputs', 'Groups and loops', 'Groups in this graph', 'Ready-made']

/** The socket a loose wire would go to on a node, and the settings that make it fit. */
export function fitting(type: string, values: Values | undefined, loose: Loose, g: GeoGraph, level: GeoGroup): { socket: string; values?: Values } | null {
  const tries: (Values | undefined)[] = [values, { ...values, data: loose.kind }]
  const near: { socket: string; values?: Values }[] = []
  for (const v of tries) {
    const shape = allShapes().find((s) => s.type === type)
    if (v?.data !== undefined && !shape?.params.find((p) => p.key === 'data')?.options?.some((o) => o[0] === v.data)) continue
    const n: GeoNode = { id: '', type, x: 0, y: 0, ...(v ? { values: v } : {}) }, all = valuesOf(n)
    for (const s of loose.out ? inputsOf(n, g, level) : outputsOf(n, g, level)) {
      const k = kindOf(s, all)
      if (k === loose.kind) return { socket: s.name, values: v }
      if (loose.out ? fits(loose.kind, k) : fits(k, loose.kind)) near.push({ socket: s.name, values: v })
    }
  }
  return near[0] ?? null
}

export function AddMenu({ x, y, graph, level, loose, onPick, onClose }: { x: number; y: number; graph: GeoGraph; level: GeoGroup; loose: Loose | null; onPick: (p: Pick) => void; onClose: () => void }): ReactNode {
  const [text, setText] = useState('')
  const [at, setAt] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState({ left: x, top: y })
  const all = useMemo(() => {
    const list: Item[] = []
    const add = (i: Omit<Item, 'words'>): void => {
      if (!loose) return void list.push({ ...i, words: `${i.label} ${i.type} ${i.note}`.toLowerCase() })
      // A fresh loop or group has geometry going through it.
      const fit = i.fresh || i.ready ? (loose.kind === 'geometry' ? { socket: 'Geometry', values: undefined } : null) : fitting(i.type, i.values, loose, graph, level)
      if (fit) list.push({ ...i, ...(fit.values ? { values: fit.values } : {}), socket: fit.socket, words: `${i.label} ${i.type} ${i.note}`.toLowerCase() })
    }
    for (const s of allShapes()) {
      if (s.type === 'group_output' && (loose || level.nodes.some((n) => n.type === 'group_output'))) continue
      if (s.type === 'reroute' && loose) continue
      add({ type: s.type, label: s.body ? `${s.label} (new)` : s.label, note: s.note, group: s.group, ...(s.body ? { fresh: true } : {}) })
    }
    for (const q of graph.groups ?? []) if (q.id !== level.id) add({ type: 'group', label: q.name, note: q.note ?? 'A group in this graph.', group: 'Groups in this graph', values: { group: q.id } })
    if (!loose || loose.out) for (const r of LIBRARY) if (!loose || r.on) add({ type: 'group', label: r.label, note: r.note, group: 'Ready-made', ready: r.id })
    return list
  }, [graph, level, loose])
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = useMemo(() => {
    if (!words.length) return [...all].sort((a, b) => order(a.group) - order(b.group))
    const score = (i: Item): number => {
      const l = i.label.toLowerCase()
      let n = 0
      for (const w of words) {
        const one = l === w || i.type === w ? 12 : l.startsWith(w) ? 8 : l.includes(w) || i.type.includes(w) ? 5 : i.group.toLowerCase().includes(w) ? 2 : i.words.includes(w) ? 1 : 0
        if (!one) return 0
        n += one
      }
      return n
    }
    return all.map((i) => ({ i, n: score(i) })).filter((r) => r.n).sort((a, b) => b.n - a.n).map((r) => r.i)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [all, text])

  // Kept inside the editor.
  useLayoutEffect(() => {
    const el = box.current, area = el?.parentElement
    if (!el || !area) return
    setPlace({ left: Math.max(4, Math.min(x, area.clientWidth - el.offsetWidth - 4)), top: Math.max(4, Math.min(y, area.clientHeight - el.offsetHeight - 4)) })
  }, [x, y])
  useEffect(() => {
    const away = (e: PointerEvent): void => {
      if (!box.current?.contains(e.target as Node)) onClose()
    }
    window.addEventListener('pointerdown', away, true)
    return () => window.removeEventListener('pointerdown', away, true)
  }, [onClose])
  useEffect(() => {
    box.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [at])

  return (
    <div ref={box} className="geo-add" style={place} role="dialog" aria-label="Add a node" onPointerDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      <input
        autoFocus
        className="geo-add__find"
        placeholder={loose ? 'Connect to…' : 'Find a node…'}
        aria-label="Find a node"
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          setAt(0)
        }}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Escape') onClose()
          else if (e.key === 'Enter' && shown[at]) onPick(shown[at])
          else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            setAt((k) => Math.max(0, Math.min(shown.length - 1, k + (e.key === 'ArrowDown' ? 1 : -1))))
          }
        }}
      />
      <div className="geo-add__list" role="listbox" aria-label="Nodes">
        {shown.map((i, k) => (
          <div key={`${i.type}-${i.label}-${i.ready ?? ''}`}>
            {!words.length && shown[k - 1]?.group !== i.group && <span className="geo-add__group">{i.group}</span>}
            <button type="button" role="option" aria-selected={k === at} title={i.note} data-add={i.ready ? `ready:${i.ready}` : i.type} onPointerMove={() => k !== at && setAt(k)} onClick={() => onPick(i)}>
              {i.label}
            </button>
          </div>
        ))}
        {!shown.length && <p className="geo-add__none">Nothing called that{loose ? ' fits this wire' : ''}.</p>}
      </div>
      {shown[at] && <p className="geo-add__note">{shown[at].note}</p>}
    </div>
  )
}

const order = (g: string): number => {
  const i = GROUP_ORDER.indexOf(g)
  return i < 0 ? 90 : i
}
