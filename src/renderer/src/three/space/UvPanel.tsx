// The flat picture beside the 3D view: the model's faces laid out on its
// texture. What is picked here is picked in the view and the other way round;
// moving it slides the texture over the model as it goes.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Grid2x2, Maximize, Shrink } from 'lucide-react'
import { ui } from '../../state/store'
import { tooltip } from '../../ui/kit'
import type { EditSelection } from '../edit-ops'
import { meshModes, type EditCache } from '../mesh-tool'
import { unwrapForPaint } from '../paint-ops'
import { drawFlat } from '../PaintSection'
import { faceStarts } from '../poly'
import { getRenderer } from '../renderer'
import { activeScene, selectedNodeId, threeState, useThreeTool } from '../state'
import { gridOf } from '../tiles'
import { liveSpace } from './engine'
import { typedNumber } from './move'
import { useSpace } from './state'
import { FlatLines } from './uv-lines'
import { corners as movedCorners, island, moveUv, spots, type UvMove } from './uv-math'

interface View { x: number; y: number; k: number }
interface Job extends UvMove {
  cache: EditCache
  corners: Uint32Array
  uv: Float32Array
  held: boolean
}

export function UvPanel(): ReactNode {
  const canvas = useRef<HTMLCanvasElement>(null), root = useRef<HTMLElement>(null)
  const [busy, setBusy] = useState(false)
  const squares = useSpace((s) => s.squares), tab = useSpace((s) => s.tab)
  useThreeTool((s) => s.version)
  useThreeTool((s) => s.selectedId)
  useThreeTool((s) => s.editPick)
  useThreeTool((s) => s.mode)
  const scene = activeScene(), id = selectedNodeId(), object = id ? scene?.getObject(id) : undefined
  const drawnUv = !!(object && scene?.objectMesh(object.id)?.geometry.getAttribute('uv'))
  // Everything the drawing and the pointer share, kept between pictures.
  const w = useRef({
    view: null as View | null, key: '', job: null as Job | null, raf: 0, pointer: { x: 0, y: 0, in: false },
    drag: null as { kind: 'pan' | 'press' | 'box'; x: number; y: number; x0: number; y0: number; shift: boolean; ctrl: boolean } | null,
    lines: null as FlatLines | null, picture: null as HTMLCanvasElement | null,
    // Points picked here, which may be at several places of the layout, are only the ones pointed at.
    mine: null as { sel: EditSelection; spots: Set<number> } | null
  }).current

  const cache = (): EditCache | null => {
    const s = activeScene(), k = selectedNodeId()
    return s && k && s.getObject(k) ? meshModes.editCache(s, k) : null
  }
  const size = (): { w: number; h: number } => ({ w: canvas.current?.clientWidth || 1, h: canvas.current?.clientHeight || 1 })
  const fit = (): void => {
    const { w: cw, h: ch } = size(), k = Math.max(40, Math.min(cw, ch) - 36)
    w.view = { k, x: (cw - k) / 2, y: (ch - k) / 2 }
    ask()
  }
  const ask = (): void => {
    w.raf ||= requestAnimationFrame(() => {
      w.raf = 0
      draw()
    })
  }
  const grid = (): number => {
    const o = activeScene()?.getObject(selectedNodeId() ?? '')
    return o ? gridOf(o) : 1
  }
  /** A point of the panel on the layout, where the whole of it is 0 to 1. */
  const toUv = (x: number, y: number): { u: number; v: number } => {
    const v = w.view!, n = grid()
    return { u: ((x - v.x) / v.k) * n, v: ((y - v.y) / v.k) * n }
  }

  const draw = (): void => {
    const c = canvas.current
    if (!c || !root.current) return
    const { w: cw, h: ch } = size(), dpr = window.devicePixelRatio || 1
    if (c.width !== Math.round(cw * dpr) || c.height !== Math.round(ch * dpr)) {
      c.width = Math.round(cw * dpr)
      c.height = Math.round(ch * dpr)
    }
    if (!w.view) return fit()
    const x = c.getContext('2d')!, v = w.view, s = activeScene(), o = s?.getObject(selectedNodeId() ?? ''), n = grid()
    x.setTransform(dpr, 0, 0, dpr, 0, 0)
    x.fillStyle = '#2b2b2b'
    x.fillRect(0, 0, cw, ch)
    if (!s || !o) return
    w.picture ??= Object.assign(document.createElement('canvas'), { width: 1024, height: 1024 })
    const sq = useSpace.getState().squares && tab === 'uv'
    drawFlat(w.picture.getContext('2d')!, s, o, w.picture.width, sq)
    x.imageSmoothingEnabled = v.k < 3000
    x.drawImage(w.picture, v.x, v.y, v.k, v.k)
    x.strokeStyle = '#6a6a6a'
    x.lineWidth = 1
    for (let i = 0; i <= n; i++) {
      const d = (i / n) * v.k
      x.strokeRect(v.x + d, v.y, 0, v.k)
      x.strokeRect(v.x, v.y + d, v.k, 0)
    }
    const e = cache()
    if (!e?.mesh.uv) return
    const j = w.job?.cache === e ? w.job : null, mesh = j ? { ...e.mesh, uv: j.uv } : e.mesh, sel = meshModes.selection(e), r = getRenderer()
    if (r) {
      const pick = threeState().editPick, at = spots(e.mesh), mine = picked(sel)
      w.lines ??= new FlatLines()
      w.lines.draw(r, mesh, { x: v.x, y: v.y, k: v.k / n, width: cw, height: ch, dpr }, sel, {
        picked: editable(), points: editable() && pick === 'verts', faces: pick === 'faces', how: `${pick}|${mine ? 'here' : 'all'}`,
        on: (i) => sel.verts.has(mesh.verts[i]) && (!mine || mine.has(at[i]))
      })
      x.drawImage(r.domElement, 0, 0, c.width, c.height, 0, 0, cw, ch)
      // The view beside it draws into the same place.
      liveSpace()?.ask('marks')
    }
    const d = w.drag
    if (d?.kind === 'box') {
      x.fillStyle = 'rgba(255,255,255,0.06)'
      x.strokeStyle = 'rgba(255,255,255,0.75)'
      x.setLineDash([4, 3])
      x.lineWidth = 1
      x.fillRect(d.x0, d.y0, d.x - d.x0, d.y - d.y0)
      x.strokeRect(d.x0, d.y0, d.x - d.x0, d.y - d.y0)
      x.setLineDash([])
    }
    if (j) {
      x.fillStyle = 'rgba(28,28,28,0.85)'
      x.font = '12px system-ui, sans-serif'
      const say = j.say
      x.fillRect(8, ch - 34, x.measureText(say).width + 20, 26)
      x.fillStyle = '#e6e6e6'
      x.fillText(say, 18, ch - 17)
    }
  }

  // ── Picking and moving ──

  const picked = (sel: EditSelection): Set<number> | undefined => (w.mine?.sel === sel ? w.mine.spots : undefined)
  /** Points or edges, by their corners on the layout. */
  const take = (e: EditCache, list: number[], how: 'only' | 'add' | 'take'): void => {
    const m = e.mesh, at = spots(m), was = meshModes.selection(e), all = new Set<number>()
    if (how !== 'only') for (const i of movedCorners(m, was, false, picked(was))) all.add(at[i])
    for (const i of list) if (how === 'take') all.delete(at[i]); else all.add(at[i])
    meshModes.pickMany(e, new Set([...all].map((i) => m.verts[i])), [], 'only')
    w.mine = { sel: meshModes.selection(e), spots: all }
  }

  const editable = (): boolean => threeState().mode === 'edit'
  /** What is under a point: a face, and the corner of it nearest. */
  const at = (e: EditCache, x: number, y: number): { face: number; corner: number } | null => {
    const m = e.mesh, uv = m.uv!, starts = faceStarts(m), p = toUv(x, y)
    for (let f = m.counts.length - 1; f >= 0; f--) {
      let inside = false, best = starts[f], bestD = Infinity
      for (let i = starts[f], b = starts[f + 1] - 1; i < starts[f + 1]; b = i++) {
        const xi = uv[i * 2], yi = uv[i * 2 + 1], xj = uv[b * 2], yj = uv[b * 2 + 1], d = (xi - p.u) ** 2 + (yi - p.v) ** 2
        if (yi > p.v !== yj > p.v && p.u < ((xj - xi) * (p.v - yi)) / (yj - yi) + xi) inside = !inside
        if (d < bestD) {
          bestD = d
          best = i
        }
      }
      if (inside) return { face: f, corner: best }
    }
    return null
  }
  const click = (x: number, y: number, more: boolean, whole: boolean): void => {
    const e = cache()
    if (!e?.mesh.uv || !editable()) return
    const hit = at(e, x, y), m = e.mesh, starts = faceStarts(m), pick = threeState().editPick, sel = meshModes.selection(e)
    if (!hit) {
      if (!more) meshModes.pickMany(e, [], [], 'only')
    } else if (whole) meshModes.pickMany(e, [], island(m, hit.face), more ? 'add' : 'only')
    else if (pick === 'faces') meshModes.pickMany(e, [], [hit.face], more ? (sel.faces.has(hit.face) ? 'take' : 'add') : 'only')
    else {
      const s = starts[hit.face], n = m.counts[hit.face], i = hit.corner, p = toUv(x, y), uv = m.uv!
      const away = (b: number): number => {
        const ax = uv[i * 2], ay = uv[i * 2 + 1], dx = uv[b * 2] - ax, dy = uv[b * 2 + 1] - ay, l = Math.hypot(dx, dy) || 1
        return Math.abs(((p.u - ax) * dy - (p.v - ay) * dx) / l)
      }
      const next = s + ((i - s + 1) % n), prev = s + ((i - s + n - 1) % n)
      const list = pick === 'verts' ? [i] : [i, away(next) < away(prev) ? next : prev], at = spots(m), here = picked(sel)
      take(e, list, more ? (list.every((q) => sel.verts.has(m.verts[q]) && (!here || here.has(at[q]))) ? 'take' : 'add') : 'only')
    }
    threeState().bump()
  }
  const boxed = (d: NonNullable<typeof w.drag>): void => {
    const e = cache()
    if (!e?.mesh.uv || !editable()) return
    const m = e.mesh, uv = m.uv!, starts = faceStarts(m), a = toUv(Math.min(d.x, d.x0), Math.min(d.y, d.y0)), b = toUv(Math.max(d.x, d.x0), Math.max(d.y, d.y0)), faces: number[] = [], list: number[] = [], how = d.ctrl ? 'take' : d.shift ? 'add' : 'only'
    const inside = (u: number, v: number): boolean => u >= a.u && u <= b.u && v >= a.v && v <= b.v
    if (threeState().editPick === 'faces') for (let f = 0; f < m.counts.length; f++) {
      let u = 0, v = 0
      for (let i = starts[f]; i < starts[f + 1]; i++) {
        u += uv[i * 2] / m.counts[f]
        v += uv[i * 2 + 1] / m.counts[f]
      }
      if (inside(u, v)) faces.push(f)
    } else for (let i = 0; i < m.verts.length; i++) if (inside(uv[i * 2], uv[i * 2 + 1])) list.push(i)
    if (threeState().editPick === 'faces') meshModes.pickMany(e, [], faces, how)
    else take(e, list, how)
    threeState().bump()
  }
  const start = (kind: UvMove['kind'], held = false, from = w.pointer): void => {
    const e = cache()
    if (!e?.mesh.uv || !editable()) return
    const list = movedCorners(e.mesh, meshModes.selection(e), threeState().editPick === 'faces', picked(meshModes.selection(e)))
    if (!list.length) return ui().toast('Pick something on the flat picture first.')
    const p = toUv(from.x, from.y), mid = { u: 0, v: 0 }
    for (const i of list) {
      mid.u += e.mesh.uv[i * 2] / list.length
      mid.v += e.mesh.uv[i * 2 + 1] / list.length
    }
    w.job = { cache: e, kind, from: p, to: p, mid, lock: null, typed: '', snap: false, corners: list, uv: e.mesh.uv.slice(), held, say: '' }
    apply()
  }
  const apply = (): void => {
    const j = w.job!
    j.uv = moveUv(j.cache.mesh.uv!, j.corners, j)
    // The texture follows on the model as well.
    meshModes.tryOn(j.cache, { mesh: { ...j.cache.mesh, uv: j.uv }, sel: meshModes.selection(j.cache) })
    ask()
  }
  const end = (keep: boolean): void => {
    const j = w.job
    if (!j) return
    w.job = null
    const c = j.cache, mine = picked(meshModes.selection(c)), same = j.uv.every((v, i) => v === c.mesh.uv![i])
    if (!keep || same) meshModes.tryOn(c, null)
    else void meshModes.run(c.scene, c.id, [{ op: 'place_uv', uv: j.uv }], { move: 'Move', turn: 'Turn', size: 'Size' }[j.kind] + ' on the flat picture', meshModes.selection(c))
      .finally(() => {
      meshModes.tryOn(c, null)
      // What was picked here stays picked here: its corners have moved, not changed.
      const now = cache()
      if (mine && now && now.mesh.verts.length === c.mesh.verts.length) {
        const at = spots(now.mesh)
        w.mine = { sel: meshModes.selection(now), spots: new Set([...mine].map((i) => at[i])) }
      }
      threeState().bump()
      ask()
    })
    ask()
  }
  const unwrap = async (): Promise<void> => {
    const s = activeScene(), k = selectedNodeId()
    if (!s || !k || busy) return
    setBusy(true)
    try {
      const out = await unwrapForPaint(s, k, { force: true })
      if (out.dropped.length) ui().toast(`Unwrapping dropped ${out.dropped.join(', ')}.`)
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    } finally {
      setBusy(false)
      threeState().bump()
    }
  }

  const fns = useRef({ start, end, apply, fit, click, unwrap, ask })
  fns.current = { start, end, apply, fit, click, unwrap, ask }

  useEffect(() => {
    const ro = new ResizeObserver(() => {
      w.view = null
      fns.current.ask()
    })
    ro.observe(canvas.current!)
    const key = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement | null, j = w.job, f = fns.current, k = e.key.toLowerCase()
      if (t?.closest('input, select, textarea') || document.querySelector('.menu, .palette, .popover, .dialog')) return
      if (!j && !root.current?.matches(':hover')) return
      const eat = (): void => {
        e.preventDefault()
        e.stopImmediatePropagation()
      }
      if (j) {
        eat()
        if (k === 'escape') return f.end(false)
        if (k === 'enter' || k === ' ') return f.end(true)
        if (k === 'x' || k === 'y') j.lock = j.lock === k ? null : k
        else if (k === 'g' || k === 'r' || k === 's') Object.assign(j, { kind: k === 'g' ? 'move' : k === 'r' ? 'turn' : 'size', from: { ...j.to } })
        else if (k === 'backspace') j.typed = j.typed.slice(0, -1)
        else if (k === '-') j.typed = j.typed.startsWith('-') ? j.typed.slice(1) : `-${j.typed}`
        else if (/^[0-9.]$/.test(k) && typedNumber(`${j.typed}${k}0`) !== null) j.typed += k
        return f.apply()
      }
      if (e.ctrlKey || e.metaKey || threeState().mode !== 'edit') return
      const c = cache()
      if (k === 'g' || k === 'r' || k === 's') f.start(k === 'g' ? 'move' : k === 'r' ? 'turn' : 'size')
      else if (k === 'a' && c) meshModes.pickMany(c, [], e.altKey ? [] : Array.from(c.mesh.counts, (_, i) => i), 'only')
      else if (k === 'l' && w.pointer.in) f.click(w.pointer.x, w.pointer.y, e.shiftKey, true)
      else if (k === 'u') void f.unwrap()
      else if (k === 'home') f.fit()
      else if (k === '1' || k === '2' || k === '3') threeState().set({ editPick: k === '1' ? 'verts' : k === '2' ? 'edges' : 'faces' })
      else return
      eat()
      threeState().bump()
    }
    window.addEventListener('keydown', key, true)
    const c = canvas.current!, wheel = (e: WheelEvent): void => {
      e.preventDefault()
      const b = c.getBoundingClientRect(), v = w.view, x = e.clientX - b.left, y = e.clientY - b.top
      if (!v) return
      const k = Math.max(40, Math.min(40000, v.k * Math.exp(-Math.max(-300, Math.min(300, e.deltaY * (e.deltaMode ? 33 : 1))) * 0.0016))), g = k / v.k
      w.view = { k, x: x - (x - v.x) * g, y: y - (y - v.y) * g }
      fns.current.ask()
    }
    c.addEventListener('wheel', wheel, { passive: false })
    return () => {
      ro.disconnect()
      window.removeEventListener('keydown', key, true)
      c.removeEventListener('wheel', wheel)
      if (w.raf) cancelAnimationFrame(w.raf)
      w.raf = 0
      if (w.job) meshModes.tryOn(w.job.cache, null)
      w.job = null
      w.lines?.dispose()
      w.lines = null
    }
  }, [w])
  // Each of the two tabs starts with the whole of it.
  useEffect(() => {
    w.view = null
    fns.current.ask()
  }, [tab, w])
  useEffect(() => {
    // Another object's layout starts whole.
    if (w.key !== (id ?? '')) w.view = null
    w.key = id ?? ''
    if (w.job && w.job.cache.id !== id) end(false)
    ask()
  })

  const spot = (e: React.PointerEvent): { x: number; y: number } => {
    const b = canvas.current!.getBoundingClientRect()
    return { x: e.clientX - b.left, y: e.clientY - b.top }
  }
  return (
    <section className="uvs" aria-label="Flat picture" ref={root}>
      <canvas
        ref={canvas}
        className="uvs__canvas"
        onContextMenu={(e) => e.preventDefault()}
        onMouseDown={(e) => { if (e.button === 1) e.preventDefault() }}
        onPointerDown={(e) => {
          const p = spot(e)
          e.currentTarget.setPointerCapture(e.pointerId)
          if (w.job) return end(e.button === 0)
          const pan = e.button === 1 || (e.button === 0 && e.altKey)
          if (e.button === 0 || pan) w.drag = { kind: pan ? 'pan' : 'press', ...p, x0: p.x, y0: p.y, shift: e.shiftKey, ctrl: e.ctrlKey }
        }}
        onPointerMove={(e) => {
          const p = spot(e), d = w.drag, j = w.job
          w.pointer = { ...p, in: true }
          if (j) {
            j.to = toUv(p.x, p.y)
            j.snap = e.ctrlKey
            return apply()
          }
          if (!d) return
          if (d.kind === 'pan' && w.view) w.view = { ...w.view, x: w.view.x + p.x - d.x, y: w.view.y + p.y - d.y }
          else if (d.kind === 'press' && Math.hypot(p.x - d.x0, p.y - d.y0) > 4) {
            // A drag that begins on something picked moves it.
            const c = cache(), hit = c?.mesh.uv && at(c, d.x0, d.y0), s = c && meshModes.selection(c)
            const on = hit && s && (threeState().editPick === 'faces' ? s.faces.has(hit.face) : s.verts.has(c!.mesh.verts[hit.corner]))
            if (on && !d.shift && !d.ctrl) {
              w.drag = null
              start('move', true, { x: d.x0, y: d.y0, in: true })
              return
            }
            d.kind = 'box'
          }
          d.x = p.x
          d.y = p.y
          ask()
        }}
        onPointerUp={(e) => {
          const d = w.drag
          w.drag = null
          if (w.job?.held) return end(true)
          if (d?.kind === 'press') click(d.x0, d.y0, e.shiftKey, false)
          else if (d?.kind === 'box') boxed(d)
          ask()
        }}
        onPointerCancel={() => { w.drag = null; end(false) }}
        onPointerLeave={() => { w.pointer.in = false }}
        onDoubleClick={(e) => { const b = canvas.current!.getBoundingClientRect(); click(e.clientX - b.left, e.clientY - b.top, e.shiftKey, true) }}
      />
      <div className="space__top uvs__top">
        <span className="space__status">{object ? object.name : 'Flat picture'}</span>
        <span className="space__gap" />
        {tab === 'uv' && object && (
          <>
            <button type="button" className="space__add uvs__unwrap" disabled={busy} onClick={() => void unwrap()} {...tooltip('Cut the model open and lay it flat again', 'U')}>
              <Shrink size={14} />
              {busy ? 'Unwrapping' : 'Unwrap'}
            </button>
            <button type="button" className="space__flat" data-act="squares" aria-pressed={squares} onClick={() => { useSpace.getState().set({ squares: !squares }); liveSpace()?.ask('scene') }} {...tooltip('Squares: uneven ones show where the picture is stretched')}>
              <Grid2x2 size={16} />
            </button>
          </>
        )}
        <button type="button" className="space__flat" onClick={fit} {...tooltip('Show all of it', 'Home')}>
          <Maximize size={15} />
        </button>
      </div>
      {object && !drawnUv && <p className="uvs__none">{object.name} is not laid flat yet. Press Unwrap.</p>}
    </section>
  )
}
