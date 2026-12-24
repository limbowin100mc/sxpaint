import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { toCss } from '../engine/color'
import { editor } from '../engine/editor'
import { decodeImage, openBytes } from '../engine/io'
import { textTool } from '../engine/tools'
import { fontString, LINE_HEIGHT } from '../engine/tools/text'
import { useEditor } from '../hooks/useEditor'
import { ui, useUi } from '../state/store'
import { confirmDiscard } from '../app/session'
import { SegmentHighlight } from '../photo/SegmentHighlight'
import { openPhotoBytes } from '../photo/segments'
import { ASSET_DRAG_TYPE, importModelFile, isModelFile, placeAssetAt } from '../three/ModelSection'

// ── Rulers ────────────────────────────────────────────────────────────────

const RULER_STEPS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000]

function Ruler({ axis }: { axis: 'h' | 'v' }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  useEditor('view', 'doc', 'cursor')
  const theme = useUi((s) => s.theme)

  useLayoutEffect(() => {
    const c = ref.current
    if (!c) return
    const dpr = window.devicePixelRatio || 1
    const len = axis === 'h' ? c.clientWidth : c.clientHeight
    const thick = 20
    c.width = (axis === 'h' ? len : thick) * dpr
    c.height = (axis === 'h' ? thick : len) * dpr
    const ctx = c.getContext('2d')!
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const css = getComputedStyle(document.documentElement)
    const ink = css.getPropertyValue('--ink-3').trim() || '#888'
    const { zoom, panX, panY } = editor.view
    const pan = axis === 'h' ? panX : panY
    const step = RULER_STEPS.find((s) => s * zoom >= 56) ?? 10000
    const minor = step / (step % 5 === 0 ? 5 : 2)
    ctx.clearRect(0, 0, c.width, c.height)
    ctx.strokeStyle = ink
    ctx.fillStyle = ink
    ctx.font = '10px "Instrument Sans Variable", sans-serif'
    ctx.lineWidth = 1
    const start = Math.floor(-pan / zoom / minor) * minor
    const end = (len - pan) / zoom
    ctx.beginPath()
    for (let v = start; v <= end; v += minor) {
      const s = Math.round(pan + v * zoom) + 0.5
      const major = Math.abs(v / step - Math.round(v / step)) < 1e-6
      const tick = major ? 10 : 4
      if (axis === 'h') {
        ctx.moveTo(s, thick)
        ctx.lineTo(s, thick - tick)
      } else {
        ctx.moveTo(thick, s)
        ctx.lineTo(thick - tick, s)
      }
      if (major) {
        const label = String(Math.round(v))
        if (axis === 'h') ctx.fillText(label, s + 3, 10)
        else {
          ctx.save()
          ctx.translate(10, s + 3)
          ctx.rotate(-Math.PI / 2)
          ctx.textAlign = 'right'
          ctx.fillText(label, 0, 0)
          ctx.restore()
        }
      }
    }
    ctx.stroke()
    // Cursor marker.
    if (editor.hover) {
      const s = axis === 'h' ? editor.docToScreen(editor.hover.x, 0).x : editor.docToScreen(0, editor.hover.y).y
      ctx.strokeStyle = css.getPropertyValue('--pigment-ring').trim() || '#fff'
      ctx.beginPath()
      if (axis === 'h') {
        ctx.moveTo(Math.round(s) + 0.5, 0)
        ctx.lineTo(Math.round(s) + 0.5, thick)
      } else {
        ctx.moveTo(0, Math.round(s) + 0.5)
        ctx.lineTo(thick, Math.round(s) + 0.5)
      }
      ctx.stroke()
    }
  })
  void theme
  return <canvas ref={ref} className={`ruler ruler--${axis}`} aria-hidden />
}

// ── Text editing overlay ──────────────────────────────────────────────────

function TextEditor(): ReactNode {
  useEditor('tool', 'view')
  const opts = useUi((s) => s.options.text)
  const primary = useUi((s) => s.primary)
  const secondary = useUi((s) => s.secondary)
  const ref = useRef<HTMLTextAreaElement>(null)
  const edit = textTool.edit
  const [, force] = useState(0)

  useEffect(() => {
    if (edit) requestAnimationFrame(() => ref.current?.focus())
  }, [edit])

  // Auto-grow to fit the text.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${el.scrollHeight}px`
  })

  if (!edit) return null
  const z = editor.view.zoom
  const p = editor.docToScreen(edit.x, edit.y)
  const color = edit.swap ? secondary : primary
  const bg = edit.swap ? primary : secondary
  return (
    <textarea
      ref={ref}
      className="text-editor"
      spellCheck={false}
      aria-label="Text"
      value={edit.text}
      placeholder="Type here"
      onChange={(e) => {
        textTool.setText(e.target.value)
        force((n) => n + 1)
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
          e.preventDefault()
          textTool.commit()
        }
      }}
      style={{
        left: p.x,
        top: p.y,
        width: edit.w * z,
        minHeight: opts.size * LINE_HEIGHT * z,
        font: fontString(z),
        lineHeight: LINE_HEIGHT,
        color: toCss(color),
        background: opts.background ? toCss(bg) : 'transparent',
        textAlign: opts.align,
        textDecoration: [opts.underline && 'underline', opts.strike && 'line-through'].filter(Boolean).join(' ') || 'none',
        caretColor: toCss({ ...color, a: 1 })
      }}
    />
  )
}

// ── The AI collaborator's cursor ──────────────────────────────────────────

function AiCursor(): ReactNode {
  useEditor('ai', 'view')
  const ai = editor.ai
  const p = editor.docToScreen(ai.x, ai.y)
  return (
    <div
      className="ai-cursor"
      data-visible={ai.visible}
      data-busy={ai.busy}
      style={{ transform: `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px)` }}
      aria-live="polite"
    >
      <svg className="ai-cursor__arrow" width="22" height="24" viewBox="0 0 22 24" aria-hidden>
        <path d="M2 2 L19 11.5 L11 13.5 L7.5 21.5 Z" fill="var(--ai)" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
      </svg>
      {ai.label && (
        <span className="ai-cursor__label">
          <span className="ai-cursor__pulse" />
          {ai.label}
        </span>
      )}
    </div>
  )
}

// ── Stage ─────────────────────────────────────────────────────────────────

export function Stage(): ReactNode {
  const viewport = useRef<HTMLDivElement>(null)
  const view = useRef<HTMLCanvasElement>(null)
  const overlay = useRef<HTMLCanvasElement>(null)
  const showRulers = useUi((s) => s.showRulers)
  // null: nothing dragged over; otherwise whether Shift asks for an insert.
  const [dropping, setDropping] = useState<'photo' | 'insert' | 'asset' | null>(null)

  useEffect(() => {
    const vp = viewport.current, v = view.current, o = overlay.current
    if (!vp || !v || !o) return
    editor.attach(v, o)
    const ro = new ResizeObserver(() => {
      const r = vp.getBoundingClientRect()
      editor.resizeStage(r.width, r.height, window.devicePixelRatio || 1)
    })
    ro.observe(vp)
    // Native listeners so the editor sees the canvas as currentTarget, and
    // wheel can be non-passive (Ctrl+wheel must not zoom the whole page).
    const handlers: [string, EventListener, AddEventListenerOptions?][] = [
      ['pointerdown', (e) => editor.handlePointerDown(e as PointerEvent)],
      ['pointermove', (e) => editor.handlePointerMove(e as PointerEvent)],
      ['pointerup', (e) => editor.handlePointerUp(e as PointerEvent)],
      ['pointercancel', (e) => editor.handlePointerUp(e as PointerEvent)],
      ['pointerleave', () => editor.handlePointerLeave()],
      ['dblclick', (e) => editor.handleDoubleClick(e as MouseEvent)],
      ['contextmenu', (e) => e.preventDefault()],
      ['wheel', (e) => editor.handleWheel(e as WheelEvent), { passive: false }]
    ]
    for (const [type, fn, opts] of handlers) o.addEventListener(type, fn, opts)
    return () => {
      ro.disconnect()
      for (const [type, fn] of handlers) o.removeEventListener(type, fn)
    }
  }, [])

  const onDrop = async (e: React.DragEvent): Promise<void> => {
    e.preventDefault()
    setDropping(null)
    const asset = e.dataTransfer.getData(ASSET_DRAG_TYPE)
    if (asset) {
      // An asset dragged from the 3D panel lands where it is dropped.
      const r = viewport.current!.getBoundingClientRect()
      const at = editor.screenToDoc(e.clientX - r.left, e.clientY - r.top)
      await placeAssetAt(asset, at.x, at.y)
      return
    }
    const file = e.dataTransfer.files[0]
    if (!file) return
    const insert = e.shiftKey
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (isModelFile(file.name)) {
      // A model goes onto the picture as 3D objects; its textures are read from beside it.
      await importModelFile(bytes, file.name, window.sxpaint?.pathForFile(file) ?? undefined)
      return
    }
    try {
      if (file.name.toLowerCase().endsWith('.sxp')) {
        if (await confirmDiscard()) await openBytes(bytes, file.name, null)
        return
      }
      if (!insert) {
        // A dropped photo opens as the picture and its segments are found.
        await openPhotoBytes(bytes, file.name, null)
        return
      }
      const img = await decodeImage(bytes, file.type || undefined)
      const r = viewport.current!.getBoundingClientRect()
      const at = editor.screenToDoc(e.clientX - r.left - img.width * editor.view.zoom / 2, e.clientY - r.top - img.height * editor.view.zoom / 2)
      editor.placeFloating(img, at, `Insert ${file.name}`)
    } catch {
      ui().toast(`Couldn't open ${file.name}. Drop a PNG, JPEG, WebP, GIF, BMP, SVG or .sxp file, or a 3D model (GLB, OBJ, STL, PLY, FBX, 3MF, USDZ).`, 'error')
    }
  }

  return (
    <main
      className="stage"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(ASSET_DRAG_TYPE)) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          setDropping('asset')
        } else if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDropping(e.shiftKey ? 'insert' : 'photo')
        }
      }}
      onDragLeave={(e) => {
        if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDropping(null)
      }}
      onDrop={onDrop}
    >
      {showRulers && (
        <>
          <div className="ruler-corner" />
          <Ruler axis="h" />
          <Ruler axis="v" />
        </>
      )}
      <div className="stage__viewport" ref={viewport} style={showRulers ? undefined : { gridColumn: '1 / -1', gridRow: '1 / -1' }}>
        <canvas ref={view} className="stage__canvas" />
        <canvas ref={overlay} className="stage__overlay" />
        <TextEditor />
        <AiCursor />
        <SegmentHighlight />
        {dropping && (
          <div className="drop-hint">
            {dropping === 'asset' ? (
              <span>Drop to place the asset here</span>
            ) : (
              <>
                <span>{dropping === 'insert' ? 'Drop to insert into this picture' : 'Drop to open the photo and find its segments'}</span>
                <small>{dropping === 'insert' ? 'Release Shift to open it as a photo instead' : 'Hold Shift to insert it into this picture instead (3D models always go into it)'}</small>
              </>
            )}
          </div>
        )}
      </div>
    </main>
  )
}
