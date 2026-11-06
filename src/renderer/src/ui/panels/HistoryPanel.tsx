import { useEffect, useRef, type ReactNode } from 'react'
import { FileImage } from 'lucide-react'
import { editor } from '../../engine/editor'
import { useEditor } from '../../hooks/useEditor'
import { Slider } from '../kit'

export function HistoryPanel(): ReactNode {
  useEditor('history', 'doc')
  const list = useRef<HTMLDivElement>(null)
  const { entries, index } = editor.history

  useEffect(() => {
    list.current?.querySelector('[data-current="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [index, entries.length])

  return (
    <>
      <div className="history" ref={list} role="list" aria-label="History">
        <button type="button" className="history__item" data-current={index === 0} onClick={() => editor.jumpHistory(0)} role="listitem">
          <FileImage size={14} style={{ color: 'var(--ink-3)' }} aria-hidden />
          <span className="history__label">{editor.name}</span>
        </button>
        {entries.map((e, i) => (
          <button
            key={`${e.time}-${i}`}
            type="button"
            role="listitem"
            className="history__item"
            data-current={index === i + 1}
            data-future={i + 1 > index}
            onClick={() => editor.jumpHistory(i + 1)}
          >
            <span className="history__label">{e.label}</span>
            {e.source === 'ai' && <span className="history__tag">AI</span>}
          </button>
        ))}
      </div>
      {entries.length > 0 && (
        <div className="history__scrub">
          <Slider block label="Step back in time" value={index} min={0} max={entries.length} onChange={(v) => editor.jumpHistory(v)} />
        </div>
      )}
    </>
  )
}
