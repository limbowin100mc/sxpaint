// A group made by a build script (three/workshop): its sizes as sliders, a
// button that shuffles what the script leaves to chance, and the script.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Play, Shuffle } from 'lucide-react'
import { Slider } from '../ui/kit'
import type { GroupData } from './types'
import { buildObject, type BuildSpec } from './workshop/host'

export function WorkshopSection({ group }: { group: GroupData }): ReactNode {
  const build = group.build!
  // What the sliders show while a build is on its way.
  const [asked, setAsked] = useState<Record<string, number>>({})
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [code, setCode] = useState<string | null>(null)
  const next = useRef<Omit<BuildSpec, 'id'> | null>(null)
  const running = useRef(false)
  useEffect(() => setAsked({}), [build])

  // One build at a time: while one runs, only the newest wish waits.
  const run = async (spec: Omit<BuildSpec, 'id'>): Promise<void> => {
    next.current = { ...next.current, ...spec, sizes: { ...next.current?.sizes, ...spec.sizes } }
    if (running.current) return
    running.current = true
    setBusy(true)
    while (next.current) {
      const job = next.current
      next.current = null
      try {
        const r = await buildObject({ id: group.id, ...job })
        setNote(r.warnings.join(' '))
        if (job.code !== undefined) setCode(null)
      } catch (err) {
        setNote(err instanceof Error ? err.message : String(err))
        setAsked({})
      }
    }
    running.current = false
    setBusy(false)
  }

  return (
    <div className="three-section">
      <span className="three-section__subtitle">Workshop</span>
      {build.sizes.map((s) => (
        <Slider
          key={s.name} block label={s.name.charAt(0).toUpperCase() + s.name.slice(1)} min={s.min} max={s.max} step={s.step}
          value={asked[s.name] ?? s.value}
          onChange={(v) => setAsked((a) => ({ ...a, [s.name]: v }))}
          onCommit={() => void run({ sizes: asked })}
        />
      ))}
      <div className="three-row-buttons">
        <button type="button" className="btn" disabled={busy} onClick={() => void run({ seed: 1 + Math.floor(Math.random() * 99999) })} title="Another version: everything the script leaves to chance is chosen again">
          <Shuffle size={14} />
          Shuffle
        </button>
        <button type="button" className="btn btn--ghost" onClick={() => setCode(code === null ? build.code : null)}>
          {code === null ? 'Edit script' : 'Close script'}
        </button>
      </div>
      {code !== null && (
        <>
          <textarea className="input three-script" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} aria-label="Build script" />
          <button type="button" className="btn" disabled={busy || !code.trim()} onClick={() => void run({ code })}>
            <Play size={14} />
            Build
          </button>
        </>
      )}
      <span className="three-note" aria-live="polite">{busy ? 'Building…' : note}</span>
    </div>
  )
}
