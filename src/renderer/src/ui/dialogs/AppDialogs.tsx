import { useState, type ReactNode } from 'react'
import { allCommands, displayShortcut } from '../../engine/commands'
import { toCss, WHITE } from '../../engine/color'
import { editor } from '../../engine/editor'
import { ui, useUi } from '../../state/store'
import { answerDiscard } from '../../app/session'
import { Dialog, Segmented } from '../kit'

const PRESETS = [
  { name: 'Screen', w: 1280, h: 800 },
  { name: 'Full HD', w: 1920, h: 1080 },
  { name: '4K', w: 3840, h: 2160 },
  { name: 'Square post', w: 1080, h: 1080 },
  { name: 'Phone wallpaper', w: 1170, h: 2532 },
  { name: 'A4 at 300 dpi', w: 2480, h: 3508 },
  { name: 'App icon', w: 1024, h: 1024 },
  { name: 'Sprite', w: 128, h: 128 },
  { name: 'Pixel art', w: 32, h: 32 }
]

export function NewImageDialog({ onClose }: { onClose: () => void }): ReactNode {
  const [w, setW] = useState(1280)
  const [h, setH] = useState(800)
  const [bg, setBg] = useState<'white' | 'transparent' | 'secondary'>('white')
  const secondary = useUi((s) => s.secondary)
  const valid = w >= 1 && h >= 1 && w <= 16384 && h <= 16384

  const create = (): void => {
    if (!valid) return
    const color = bg === 'white' ? WHITE : bg === 'secondary' ? secondary : null
    editor.newDocument(w, h, color)
    onClose()
  }

  return (
    <Dialog
      title="New image"
      lede="Pick a size to start from, or type your own."
      onClose={onClose}
      wide
      footerNote={valid ? `${w} × ${h} px` : 'Width and height must be between 1 and 16384 px.'}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" onClick={create} disabled={!valid}>
            Create
          </button>
        </>
      }
    >
      <div className="preset-list" role="group" aria-label="Sizes">
        {PRESETS.map((p) => (
          <button
            key={p.name}
            type="button"
            className="preset"
            aria-pressed={p.w === w && p.h === h}
            onClick={() => {
              setW(p.w)
              setH(p.h)
            }}
            onDoubleClick={create}
          >
            <span className="preset__name">{p.name}</span>
            <span className="preset__size">
              {p.w} × {p.h}
            </span>
          </button>
        ))}
      </div>
      <div className="form-grid">
        <label className="field">
          <span className="field__label">Width (px)</span>
          <input className="input num" type="number" min={1} max={16384} value={w} onChange={(e) => setW(Math.round(Number(e.target.value)))} onKeyDown={(e) => e.key === 'Enter' && create()} />
        </label>
        <label className="field">
          <span className="field__label">Height (px)</span>
          <input className="input num" type="number" min={1} max={16384} value={h} onChange={(e) => setH(Math.round(Number(e.target.value)))} onKeyDown={(e) => e.key === 'Enter' && create()} />
        </label>
      </div>
      <div className="field">
        <span className="field__label">Background</span>
        <Segmented
          ariaLabel="Background"
          value={bg}
          onChange={setBg}
          options={[
            { value: 'white', label: 'White' },
            { value: 'transparent', label: 'Transparent' },
            {
              value: 'secondary',
              label: 'Secondary color',
              icon: <span style={{ width: 12, height: 12, borderRadius: 3, background: toCss(secondary), boxShadow: 'inset 0 0 0 1px rgba(128,128,128,.4)' }} />
            }
          ]}
        />
      </div>
    </Dialog>
  )
}

export function UnsavedDialog({ name }: { name: string }): ReactNode {
  return (
    <Dialog
      title={`Save changes to ${name}?`}
      lede="Your changes will be lost if you don't save them."
      onClose={() => answerDiscard('cancel')}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={() => answerDiscard('cancel')}>
            Cancel
          </button>
          <button type="button" className="btn" onClick={() => answerDiscard('discard')}>
            Don't save
          </button>
          <button type="button" className="btn btn--primary" data-autofocus onClick={() => answerDiscard('save')}>
            Save
          </button>
        </>
      }
    >
      <span />
    </Dialog>
  )
}

export function ShortcutsDialog({ onClose }: { onClose: () => void }): ReactNode {
  const groups = new Map<string, { label: string; shortcut: string }[]>()
  for (const c of allCommands()) {
    if (!c.shortcut) continue
    const g = c.group ?? 'Other'
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g)!.push({ label: c.label.replace('…', ''), shortcut: c.shortcut })
  }
  const extra = [
    { label: 'Pan', shortcut: 'Space + drag' },
    { label: 'Zoom', shortcut: 'Ctrl + wheel' },
    { label: 'Pick a color while painting', shortcut: 'Alt + click' },
    { label: 'Straight line from last point', shortcut: 'Shift + click' }
  ]
  return (
    <Dialog title="Keyboard shortcuts" onClose={onClose} wide>
      <div className="shortcut-table">
        {[...groups.entries(), ['Canvas', extra] as const].map(([group, items]) => (
          <div key={group} style={{ display: 'contents' }}>
            <h3>{group}</h3>
            {items.map((it) => (
              <div key={it.label} className="shortcut-table__row">
                <span>{it.label}</span>
                <span className="kbd">{displayShortcut(it.shortcut)}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </Dialog>
  )
}

export function AboutDialog({ onClose }: { onClose: () => void }): ReactNode {
  const [version, setVersion] = useState('')
  void window.sxpaint?.getAppInfo().then((i) => setVersion(i.version))
  return (
    <Dialog title="sxpaint" lede={version ? `Version ${version}` : undefined} onClose={onClose}>
      <p style={{ margin: 0, maxWidth: '58ch', color: 'var(--ink-2)' }}>
        A paint studio for 2D layers and 3D objects. Any AI that speaks MCP can draw on your canvas: connect one from the AI menu.
      </p>
      <p style={{ margin: 0, color: 'var(--ink-3)' }}>Built with Electron, React and three.js.</p>
      <button type="button" className="btn" style={{ alignSelf: 'flex-start' }} onClick={() => ui().openDialog('connect-ai')}>
        Connect an AI
      </button>
    </Dialog>
  )
}
