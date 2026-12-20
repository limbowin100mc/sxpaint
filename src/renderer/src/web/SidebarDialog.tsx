import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, AtSign, PanelRight } from 'lucide-react'
import { editor } from '../engine/editor'
import { baseName } from '../engine/io'
import type { Layer } from '../engine/layer'
import type { Rect } from '../engine/geom'
import { ui } from '../state/store'
import { Dialog, IconButton, Segmented, Select, Toggle } from '../ui/kit'
import {
  ICON_MOTIONS, SIDEBAR_DEFAULTS, WebExportError, buildSidebar, candidateLayers, parsePanelLinks, writeBundle, type IconMotion
} from './sidebar'
import './web.css'

interface Row {
  layer: Layer
  bounds: Rect
  on: boolean
  label: string
  href: string
  /** The link's panel as typed: one link per line, "Label | /address". Empty for none. */
  panel: string
  /** Whether the box for typing it is showing. */
  panelOpen: boolean
  /** A social icon for the site's footer instead of a link of the bar. */
  social: boolean
}

// What was typed last time, so exporting again doesn't mean typing every link again.
const remembered = {
  rows: new Map<string, { on: boolean; label: string; href: string; panel: string; social: boolean }>(),
  title: null as string | null,
  accent: SIDEBAR_DEFAULTS.accent,
  motion: SIDEBAR_DEFAULTS.motion as IconMotion,
  detail: String(SIDEBAR_DEFAULTS.iconPx),
  side: SIDEBAR_DEFAULTS.side as 'left' | 'right',
  straighten: SIDEBAR_DEFAULTS.straighten,
  open: true
}

const DETAILS = [
  { value: '96', label: 'Light' },
  { value: '128', label: 'Sharp' },
  { value: '192', label: 'Extra sharp' }
]

function initialRows(): Row[] {
  return candidateLayers().map((c) => {
    const was = remembered.rows.get(c.layer.id)
    return {
      layer: c.layer,
      bounds: c.bounds,
      on: was?.on ?? !c.backdrop,
      label: was?.label ?? c.layer.name,
      href: was?.href ?? '#',
      panel: was?.panel ?? '',
      panelOpen: !!was?.panel.trim(),
      social: was?.social ?? false
    }
  })
}

/** The layer's artwork, cropped to what's painted. */
function Thumb({ row }: { row: Row }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const c = ref.current
    const ctx = c?.getContext('2d')
    if (!c || !ctx) return
    const { x, y, w, h } = row.bounds
    const side = Math.max(w, h, 1)
    ctx.clearRect(0, 0, c.width, c.height)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(row.layer.canvas, x + w / 2 - side / 2, y + h / 2 - side / 2, side, side, 0, 0, c.width, c.height)
  }, [row.layer, row.bounds])
  return <canvas ref={ref} className="wb-item__thumb" width={64} height={64} aria-hidden="true" />
}

export function ExportSidebarDialog({ onClose }: { onClose: () => void }): ReactNode {
  const [rows, setRows] = useState<Row[]>(initialRows)
  const [title, setTitle] = useState(remembered.title ?? (editor.name.replace(/\.[^.]+$/, '').replace(/^Untitled$/, '') || ''))
  const [accent, setAccent] = useState(remembered.accent)
  const [motion, setMotion] = useState<IconMotion>(remembered.motion)
  const [detail, setDetail] = useState(remembered.detail)
  const [side, setSide] = useState(remembered.side)
  const [straighten, setStraighten] = useState(remembered.straighten)
  const [open, setOpen] = useState(remembered.open)
  const [progress, setProgress] = useState<number | null>(null)
  const abort = useRef<AbortController | null>(null)

  const chosen = rows.filter((r) => r.on && !r.social)
  const footer = rows.filter((r) => r.on && r.social)
  const withPanel = chosen.filter((r) => parsePanelLinks(r.panel).length > 0).length
  const busy = progress !== null
  const patch = (i: number, p: Partial<Row>): void => setRows((all) => all.map((r, j) => (j === i ? { ...r, ...p } : r)))
  const move = (i: number, by: number): void =>
    setRows((all) => {
      const j = i + by
      if (j < 0 || j >= all.length) return all
      const next = [...all]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next
    })

  const run = async (): Promise<void> => {
    const api = window.sxpaint
    const folder = await api?.pickFolder('Choose a folder for the sidebar')
    if (!folder) return
    for (const r of rows) remembered.rows.set(r.layer.id, { on: r.on, label: r.label, href: r.href, panel: r.panel, social: r.social })
    Object.assign(remembered, { title, accent, motion, detail, side, straighten, open })
    const ctrl = new AbortController()
    abort.current = ctrl
    setProgress(0)
    try {
      const bundle = await buildSidebar({
        items: chosen.map((r) => ({ layers: [r.layer], label: r.label, href: r.href, panel: { title: '', links: parsePanelLinks(r.panel) } })),
        socials: footer.map((r) => ({ layers: [r.layer], label: r.label, href: r.href })),
        active: 0,
        title,
        accent,
        side,
        iconPx: Number(detail),
        frames: SIDEBAR_DEFAULTS.frames,
        motion,
        straighten,
        onProgress: setProgress,
        signal: ctrl.signal
      })
      const preview = await writeBundle(folder, bundle)
      ui().toast(`Exported the sidebar to ${baseName(folder)}`)
      if (open) void api?.openWithSystem(preview).catch(() => ui().toast(`Open ${baseName(preview)} in that folder to see it.`))
      onClose()
    } catch (err) {
      if ((err as Error).name === 'AbortError') ui().toast('Export cancelled.')
      else if (err instanceof WebExportError) ui().toast((err as Error).message, 'error')
      else ui().toast(`Couldn't export the sidebar. ${(err as Error).message}`, 'error')
      setProgress(null)
    } finally {
      abort.current = null
    }
  }

  const close = (): void => {
    abort.current?.abort()
    onClose()
  }

  return (
    <Dialog
      title="Export web sidebar"
      lede="Each layer becomes one link of a navigation bar for a website, with its icon rendered in 3D. You get a folder of HTML, CSS and JavaScript that works in light and dark mode."
      wide
      onClose={close}
      footerNote={
        busy
          ? `Rendering icons, ${Math.round((progress ?? 0) * 100)}%`
          : chosen.length
            ? `${chosen.length} ${chosen.length === 1 ? 'link' : 'links'}${withPanel ? `, ${withPanel} with a panel` : ''}${footer.length ? `, ${footer.length} ${footer.length === 1 ? 'footer icon' : 'footer icons'}` : ''}`
            : footer.length
              ? 'The bar needs at least one link of its own.'
              : undefined
      }
      footer={
        <>
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={busy || chosen.length === 0} onClick={() => void run()}>
            {busy ? 'Exporting…' : 'Choose folder and export…'}
          </button>
        </>
      }
    >
      {rows.length === 0 ? (
        <p className="wb-empty">
          There's nothing to turn into links yet. Put each icon on its own layer (a 3D layer per icon works best), then open this again.
        </p>
      ) : (
        <div className="field">
          <span className="field__label">Links, in the order they sit on the canvas</span>
          <ul className="wb-items">
            {rows.map((r, i) => (
              <li key={r.layer.id} className="wb-item" data-off={!r.on}>
                <input
                  type="checkbox"
                  className="wb-item__check"
                  checked={r.on}
                  aria-label={`Include ${r.layer.name}`}
                  onChange={(e) => patch(i, { on: e.target.checked })}
                />
                <Thumb row={r} />
                <input
                  className="input wb-item__label"
                  value={r.label}
                  placeholder={r.layer.name}
                  aria-label={`Name of link ${i + 1}`}
                  disabled={!r.on}
                  onChange={(e) => patch(i, { label: e.target.value })}
                />
                <input
                  className="input wb-item__href"
                  value={r.href}
                  placeholder="/page.html"
                  aria-label={`Address of link ${i + 1}`}
                  spellCheck={false}
                  disabled={!r.on}
                  onChange={(e) => patch(i, { href: e.target.value })}
                />
                <IconButton
                  label={r.panelOpen ? 'Hide panel links' : 'Give this link a panel'}
                  small
                  pressed={r.panelOpen && !r.social}
                  disabled={!r.on || r.social}
                  className={!r.social && parsePanelLinks(r.panel).length ? 'wb-item__has-panel' : undefined}
                  onClick={() => patch(i, { panelOpen: !r.panelOpen })}
                >
                  <PanelRight size={14} />
                </IconButton>
                <IconButton
                  label={r.social ? 'Put back in the bar' : 'Make this a social icon for the footer'}
                  small
                  pressed={r.social}
                  disabled={!r.on}
                  onClick={() => patch(i, { social: !r.social })}
                >
                  <AtSign size={14} />
                </IconButton>
                <IconButton label="Move up" small disabled={i === 0} onClick={() => move(i, -1)}>
                  <ArrowUp size={14} />
                </IconButton>
                <IconButton label="Move down" small disabled={i === rows.length - 1} onClick={() => move(i, 1)}>
                  <ArrowDown size={14} />
                </IconButton>
                {r.panelOpen && !r.social && (
                  <textarea
                    className="input wb-item__panel"
                    value={r.panel}
                    rows={3}
                    placeholder={'One link per line, like:\nAll projects | /projects.html'}
                    aria-label={`Panel links of ${r.label || r.layer.name}`}
                    spellCheck={false}
                    disabled={!r.on}
                    onChange={(e) => patch(i, { panel: e.target.value })}
                  />
                )}
              </li>
            ))}
          </ul>
          <span className="wb-note">
            The second box is where each link goes, like /pricing.html. The panel button gives a link a slide-out panel of its own links: write one per
            line, with its address after a | sign. The @ button takes a layer out of the bar and makes it a social icon for your site's footer.
          </span>
        </div>
      )}

      <div className="form-grid">
        <label className="field">
          <span className="field__label">Name at the top</span>
          <input className="input" value={title} placeholder="Leave empty for none" onChange={(e) => setTitle(e.target.value)} />
        </label>
        <div className="field">
          <span className="field__label">Accent color</span>
          <span className="wb-accent">
            <input type="color" className="wb-accent__swatch" value={accent} aria-label="Accent color" onChange={(e) => setAccent(e.target.value)} />
            <span className="num">{accent}</span>
          </span>
        </div>
      </div>

      <div className="form-grid">
        <div className="field">
          <span className="field__label">Icon movement</span>
          <Select<IconMotion>
            label="Icon movement"
            value={motion}
            options={ICON_MOTIONS.map((m) => ({ value: m.id, label: m.label }))}
            onChange={setMotion}
          />
          <span className="wb-note">{ICON_MOTIONS.find((m) => m.id === motion)?.note}</span>
        </div>
        <div className="field">
          <span className="field__label">Icon detail</span>
          <Segmented ariaLabel="Icon detail" value={detail} options={DETAILS} onChange={setDetail} />
          <span className="wb-note num">{detail} px frames. Sharper icons make larger files.</span>
        </div>
      </div>

      <div className="form-grid">
        <div className="field">
          <span className="field__label">Side of the page</span>
          <Segmented<'left' | 'right'>
            ariaLabel="Side of the page"
            value={side}
            options={[{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }]}
            onChange={setSide}
          />
        </div>
        <div className="field wb-toggles">
          <Toggle label="Same viewing angle for every 3D icon" checked={straighten} onChange={setStraighten} />
          <Toggle label="Open the preview when it's done" checked={open} onChange={setOpen} />
        </div>
      </div>

      {busy && (
        <div className="wb-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((progress ?? 0) * 100)}>
          <div className="wb-progress__fill" style={{ width: `${(progress ?? 0) * 100}%` }} />
        </div>
      )}
    </Dialog>
  )
}
