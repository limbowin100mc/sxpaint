// The geometry node editor: a panel over the canvas with an object's graph as
// boxes and wires, worked like the material node editor. Drag from a dot to
// another to connect (or into the open, for a list of what fits), drag a wire
// off an input to take it out. Shift+A or Space adds, Shift-drag selects,
// Ctrl+G groups, Tab opens and leaves a group, M switches nodes off, Ctrl+Shift
// click shows what a node makes on the canvas. Every change is one undo step;
// a number being dragged shows on the object as it goes.

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { AlignLeft, Plus, SlidersHorizontal, X } from 'lucide-react'
import { useEditor } from '../../hooks/useEditor'
import { IconButton } from '../../ui/kit'
import type { SceneLayer } from '../scene-layer'
import { allScenes } from '../state'
import type { ModifierData, ObjectData } from '../types'
import { AddMenu, type Loose, type Pick } from './AddMenu'
import { copyNodes, dissolve, frameNodes, pasteNodes, removeNodes, type GeoClip } from './clip'
import { makeOwn } from './api'
import { addAsGroup, graphSteps, usersOf } from './edit'
import type { GeoResult } from './host'
import {
  fits, freeName, inputsOf, kindOf, KIND_LABELS, layOut, levelOf, makeGroup, NODE_HEAD, NODE_ROW, NODE_W, nodeHeight, openGroup, outKind, outputsOf, paramsOf, paramHeight, shapeOf, valuesOf, withLevel,
  type GeoGraph, type GeoGroup, type GeoNode, type GeoPort, type Kind, type Values
} from './graph'
import { readyGraph } from './library'
import { commitGraph, LiveGraph } from './live'
import { GeoNodeBox } from './NodeBox'
import { useSpace } from '../space/state'
import { closeGeoEditor, useGeoEditor } from './open'
import { Ports } from './Ports'
import { getGraph } from './store'
import './nodes'

const ZOOM_MIN = 0.2, ZOOM_MAX = 2, DOT = 16, FRAME_PAD = 16, FRAME_LABEL = 24

/** Copied nodes, shared by every graph. */
let clipboard: GeoClip | null = null

interface View { x: number; y: number; z: number }
interface Spot { x: number; y: number }

/** A group's node in the graph, and the group: the way into where you are. */
interface Crumb { node: string; group: string }

export function GeoEditor(): ReactNode {
  useEditor('layers', 'history')
  const { objectId, stepId } = useGeoEditor()
  let found: { scene: SceneLayer; object: ObjectData; step: ModifierData; graph: GeoGraph } | null = null
  for (const scene of objectId ? allScenes() : []) {
    const object = scene.getObject(objectId!), step = object && graphSteps(object).find((m) => m.id === stepId), graph = getGraph(step?.graph)
    if (object && step && graph) found = { scene, object, step, graph }
  }
  const missing = !!objectId && !found
  useEffect(() => {
    if (missing) closeGeoEditor()
  }, [missing])
  return found ? <GraphView key={`${objectId}/${stepId}`} {...found} /> : null
}

/** The last answer of the graph, looked at a few times a second. */
function useAnswer(scene: SceneLayer, object: string, step: string): { result: GeoResult | null; pending: boolean } {
  const [now, setNow] = useState<{ result: GeoResult | null; pending: boolean }>({ result: null, pending: false })
  useEffect(() => {
    const look = (): void => {
      const s = scene.graphState(object, step)
      setNow((p) => (p.result === (s?.result ?? null) && p.pending === !!s?.pending ? p : { result: s?.result ?? null, pending: !!s?.pending }))
    }
    look()
    const t = setInterval(look, 120)
    return () => clearInterval(t)
  }, [scene, object, step])
  return now
}

/** Where a node's dots are, relative to the node. */
export function socketSpots(n: GeoNode, g: GeoGraph, level: GeoGroup): { in: Map<string, number>; out: Map<string, number> } {
  const out = new Map<string, number>(), into = new Map<string, number>()
  if (n.type === 'reroute') return { in: new Map([['in', DOT / 2]]), out: new Map([['out', DOT / 2]]) }
  let y = NODE_HEAD + 4
  for (const s of outputsOf(n, g, level)) {
    out.set(s.name, y + NODE_ROW / 2)
    y += NODE_ROW
  }
  if (n.type === 'group_input') out.set('+', y + NODE_ROW / 2)
  if (shapeOf(n.type)?.body) y += NODE_ROW
  for (const p of paramsOf(n)) y += paramHeight(p)
  for (const s of inputsOf(n, g, level)) {
    into.set(s.name, y + NODE_ROW / 2)
    y += NODE_ROW
  }
  if (n.type === 'group_output') into.set('+', y + NODE_ROW / 2)
  return { in: into, out }
}

function GraphView({ scene, object, step, graph }: { scene: SceneLayer; object: ObjectData; step: ModifierData; graph: GeoGraph }): ReactNode {
  // What is drawn while something is dragged.
  const [draft, setDraft] = useState<GeoGraph | null>(null)
  const g = draft ?? graph
  const [path, setPath] = useState<Crumb[]>([])
  const good: Crumb[] = []
  for (const c of path) {
    if (!levelOf(g, good.at(-1)?.group ?? null).nodes.some((n) => n.id === c.node && n.values?.group === c.group)) break
    good.push(c)
  }
  const scope = good.at(-1)?.group ?? null
  const way = good.map((c) => c.node)
  const level = levelOf(g, scope), base = levelOf(graph, scope)
  const [view, setViewState] = useState<View>({ x: 40, y: 40, z: 1 })
  const viewRef = useRef(view)
  const setView = useCallback((v: View): void => {
    viewRef.current = v
    setViewState(v)
  }, [])
  const [selected, setSelected] = useState<string[]>([])
  const [frameSel, setFrameSel] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [wire, setWire] = useState<(Loose & Spot) | null>(null)
  const [box, setBox] = useState<{ a: Spot; b: Spot } | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; loose: Loose | null } | null>(null)
  const [note, setNote] = useState('')
  const [ports, setPorts] = useState(false)
  const [eye, setEye] = useState<{ path: string[]; node: string } | null>(null)
  const [height, setHeight] = useState(() => Math.min(window.innerHeight * 0.46, 480))
  const area = useRef<HTMLDivElement>(null), section = useRef<HTMLElement>(null)
  const active = useRef(true)
  // In the 3D space's Geometry Nodes tab it is part of the window, and stays.
  const fixed = useSpace((s) => s.open && s.tab === 'nodes')
  const pointer = useRef<Spot | null>(null)
  const { result, pending } = useAnswer(scene, object.id, step.id)
  const live = useMemo(() => new LiveGraph(scene, object.id, step.id), [scene, object.id, step.id])
  const shared = usersOf(scene, step.graph!).filter((u) => u.step.id !== step.id || u.object.id !== object.id)

  useEffect(() => {
    if (good.length < path.length) setPath(good)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [good.length, path.length])
  useEffect(() => {
    setSelected([])
    setFrameSel(null)
    setMenu(null)
  }, [scope])

  // The node whose geometry the canvas shows in place of the result.
  const eyeThere = !!eye && eye.path.reduce<GeoGroup | null>((l, id) => (l && g.groups?.find((q) => q.id === l.nodes.find((n) => n.id === id)?.values?.group)) || null, g)?.nodes.some((n) => n.id === eye.node)
  useEffect(() => {
    if (eye && !eyeThere) setEye(null)
  }, [eye, eyeThere])
  useEffect(() => {
    scene.showNode(object.id, step.id, eye)
  }, [scene, object.id, step.id, eye])
  useEffect(() => () => scene.showNode(object.id, step.id, null), [scene, object.id, step.id])

  // ── Changes ──

  const commit = (next: GeoGraph, label: string): boolean => {
    setDraft(null)
    try {
      commitGraph(scene, object.id, step.id, next, label)
      setNote('')
      return true
    } catch (err) {
      setNote(plain(err))
      return false
    }
  }
  const attempt = (make: () => { graph: GeoGraph; pick?: string[] }, label: string): void => {
    try {
      const r = make()
      if (commit(r.graph, label) && r.pick) setSelected(r.pick)
    } catch (err) {
      setNote(plain(err))
    }
  }
  const change = (next: Partial<GeoGroup>, label: string): boolean => commit(withLevel(graph, scope, next), label)
  const withValue = (id: string, key: string, v: unknown): GeoGraph =>
    withLevel(graph, scope, { nodes: base.nodes.map((n) => (n.id === id ? { ...n, values: { ...n.values, [key]: v } } : n)) })
  const sink = (id: string, key: string, label: string) => ({
    start: () => live.start(),
    to: (v: unknown) => {
      const next = withValue(id, key, v)
      setDraft(next)
      live.to(next)
    },
    end: (v: unknown | null) => {
      setDraft(null)
      try {
        live.end(v === null ? null : withValue(id, key, v), label)
      } catch (err) {
        setNote(plain(err))
      }
    },
    set: (v: unknown) => void commit(withValue(id, key, v), label)
  })

  // ── Where things are ──

  const rect = (): DOMRect => area.current!.getBoundingClientRect()
  const local = (e: { clientX: number; clientY: number }): Spot => {
    const r = rect(), v = viewRef.current
    return { x: (e.clientX - r.left - v.x) / v.z, y: (e.clientY - r.top - v.y) / v.z }
  }
  const byId = useMemo(() => new Map(level.nodes.map((n) => [n.id, n])), [level])
  const spots = useMemo(() => new Map(level.nodes.map((n) => [n.id, socketSpots(n, g, level)])), [level, g])
  const size = (n: GeoNode): { w: number; h: number } => (n.type === 'reroute' ? { w: DOT, h: DOT } : { w: NODE_W, h: nodeHeight(n, g, level) + (n.type === 'group_input' || n.type === 'group_output' ? NODE_ROW : 0) })
  const outAt = (id: string, s: string): Spot | null => {
    const n = byId.get(id), y = spots.get(id)?.out.get(s)
    return n && y !== undefined ? { x: n.x + size(n).w, y: n.y + y } : null
  }
  const inAt = (id: string, s: string): Spot | null => {
    const n = byId.get(id), y = spots.get(id)?.in.get(s)
    return n && y !== undefined ? { x: n.x, y: n.y + y } : null
  }
  const linked = useMemo(() => new Set(level.links.flatMap((l) => [`${l.to}.${l.in}`, `${l.from}>${l.out}`])), [level])
  const around = (list: GeoNode[]): { x: number; y: number; w: number; h: number } | null => {
    if (!list.length) return null
    const x0 = Math.min(...list.map((n) => n.x)), y0 = Math.min(...list.map((n) => n.y)), x1 = Math.max(...list.map((n) => n.x + size(n).w)), y1 = Math.max(...list.map((n) => n.y + size(n).h))
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
  }
  const frameBox = (ids: string[]): { x: number; y: number; w: number; h: number } | null => {
    const b = around(ids.map((id) => byId.get(id)!).filter(Boolean))
    return b && { x: b.x - FRAME_PAD, y: b.y - FRAME_PAD - FRAME_LABEL, w: b.w + FRAME_PAD * 2, h: b.h + FRAME_PAD * 2 + FRAME_LABEL }
  }
  const frameAll = (only?: string[]): void => {
    const b = around(only?.length ? level.nodes.filter((n) => only.includes(n.id)) : level.nodes)
    if (!b || !area.current) return
    const r = rect(), z = Math.max(ZOOM_MIN, Math.min(1, (r.width - 60) / b.w, (r.height - 60) / b.h))
    setView({ z, x: r.width / 2 - (b.x + b.w / 2) * z, y: r.height / 2 - (b.y + b.h / 2) * z })
  }
  useEffect(() => {
    frameAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope])

  useEffect(() => {
    const el = area.current
    if (!el) return
    const wheel = (e: WheelEvent): void => {
      if ((e.target as Element).closest('.geo-add, .geo-ports')) return
      e.preventDefault()
      const r = el.getBoundingClientRect(), v = viewRef.current
      const z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, v.z * Math.exp(-e.deltaY * 0.0015))), px = e.clientX - r.left, py = e.clientY - r.top
      setView({ z, x: px - ((px - v.x) * z) / v.z, y: py - ((py - v.y) * z) / v.z })
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [setView])

  // ── Dragging ──

  const follow = (move: (e: PointerEvent) => void, up: (e: PointerEvent) => void): void => {
    const end = (e: PointerEvent): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      up(e)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
  }

  const onBackground = (e: ReactPointerEvent): void => {
    if (e.target !== e.currentTarget && !(e.target as Element).classList.contains('nodes__frame')) return
    setMenu(null)
    setFrameSel(null)
    if (e.shiftKey && e.button === 0) {
      e.preventDefault()
      const a = local(e), keep = e.ctrlKey || e.metaKey ? selected : []
      let b = a
      setBox({ a, b })
      follow(
        (ev) => {
          b = local(ev)
          setBox({ a, b })
        },
        () => {
          setBox(null)
          const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y)
          const hit = level.nodes.filter((n) => n.x < x1 && n.x + size(n).w > x0 && n.y < y1 && n.y + size(n).h > y0)
          setSelected([...new Set([...keep, ...hit.map((n) => n.id)])])
        }
      )
      return
    }
    setSelected([])
    const v0 = viewRef.current, s = { x: e.clientX, y: e.clientY }
    follow((ev) => setView({ ...viewRef.current, x: v0.x + ev.clientX - s.x, y: v0.y + ev.clientY - s.y }), () => undefined)
  }

  /** After a move: a node dropped in a frame joins it, one dragged out leaves. */
  const refit = (next: GeoGraph, moved: Set<string>): GeoGraph => {
    const lv = levelOf(next, scope)
    if (!lv.frames?.length) return next
    const nodes = new Map(lv.nodes.map((n) => [n.id, n]))
    let frames = lv.frames
    for (const id of moved) {
      const n = nodes.get(id)!, cx = n.x + size(n).w / 2, cy = n.y + size(n).h / 2
      const inside = (f: { nodes: string[] }): boolean => {
        const b = around(f.nodes.filter((m) => !moved.has(m)).map((m) => nodes.get(m)!).filter(Boolean))
        return !!b && cx > b.x - FRAME_PAD && cx < b.x + b.w + FRAME_PAD && cy > b.y - FRAME_PAD - FRAME_LABEL && cy < b.y + b.h + FRAME_PAD
      }
      const now = frames.find((f) => f.nodes.includes(id))
      if (now && (now.nodes.every((m) => moved.has(m)) || inside(now))) continue
      const to = frames.find((f) => f !== now && f.nodes.some((m) => !moved.has(m)) && inside(f))
      if (now || to) frames = frames.map((f) => ({ ...f, nodes: f === to ? [...f.nodes, id] : f.nodes.filter((m) => m !== id) })).filter((f) => f.nodes.length)
    }
    return frames === lv.frames ? next : withLevel(next, scope, { frames })
  }

  const dragNodes = (e: ReactPointerEvent, ids: string[], keepFrames: boolean, onClick?: () => void): void => {
    e.preventDefault()
    const s = { x: e.clientX, y: e.clientY }, set = new Set(ids)
    let moved: GeoGraph | null = null
    follow(
      (ev) => {
        if (!moved && Math.hypot(ev.clientX - s.x, ev.clientY - s.y) < 3) return
        const z = viewRef.current.z, dx = (ev.clientX - s.x) / z, dy = (ev.clientY - s.y) / z
        moved = withLevel(graph, scope, { nodes: base.nodes.map((n) => (set.has(n.id) ? { ...n, x: Math.round(n.x + dx), y: Math.round(n.y + dy) } : n)) })
        setDraft(moved)
      },
      () => {
        if (moved) commit(keepFrames ? moved : refit(moved, set), ids.length > 1 ? 'Move nodes' : 'Move node')
        else onClick?.()
      }
    )
  }

  const onNode = (e: ReactPointerEvent, n: GeoNode): void => {
    if (e.button !== 0 || (e.target as Element).closest('button, input, select, .nodes__socket')) return
    setFrameSel(null)
    setMenu(null)
    if ((e.ctrlKey || e.metaKey) && e.shiftKey) return look(n)
    if (e.shiftKey) return setSelected((s) => (s.includes(n.id) ? s.filter((x) => x !== n.id) : [...s, n.id]))
    const ids = selected.includes(n.id) ? selected : [n.id]
    if (!selected.includes(n.id)) setSelected([n.id])
    dragNodes(e, ids, false, () => setSelected([n.id]))
  }

  const makes = (n: GeoNode): boolean => outputsOf(n, g, level).some((o) => kindOf(o, valuesOf(n)) === 'geometry')
  /** Shows what a node makes on the canvas; again, or on the output: the result. */
  const look = (n: GeoNode): void => {
    if (n.type === 'group_output' || !makes(n) || (eye?.node === n.id && eye.path.join('/') === way.join('/'))) setEye(null)
    else setEye({ path: way, node: n.id })
  }

  // ── Wires ──

  const connect = (links: GeoGroup['links'], from: { node: string; out: string }, to: { node: string; in: string }, start = graph): GeoGraph => {
    let next = withLevel(start, scope, { links })
    let lv = levelOf(next, scope)
    const a = lv.nodes.find((n) => n.id === from.node)!, b = lv.nodes.find((n) => n.id === to.node)!
    // A wire on a "+" makes an input or an output of the graph.
    if (from.out === '+') {
      const s = inputsOf(b, next, lv).find((x) => x.name === to.in)
      if (!s) throw new Error('Drop it on an input of a node.')
      const v = valuesOf(b), kind = kindOf(s, v), def = v[s.name]
      const port: GeoPort = { name: freeName(s.label, lv.inputs.map((p) => p.name)), kind, ...(kind !== 'geometry' && def !== undefined ? { default: def } : {}), ...sliderRange(kind, Number(def) || 0, s.min, s.max), ...(s.step !== undefined ? { step: s.step } : {}) }
      next = withLevel(next, scope, { inputs: [...lv.inputs, port] })
      from = { ...from, out: port.name }
    } else if (to.in === '+') {
      const s = outputsOf(a, next, lv).find((x) => x.name === from.out)
      const port: GeoPort = { name: freeName(s?.label ?? 'Value', lv.outputs.map((p) => p.name)), kind: outKind(a, from.out, next, lv) ?? 'float' }
      next = withLevel(next, scope, { outputs: [...lv.outputs, port] })
      to = { ...to, in: port.name }
    }
    lv = levelOf(next, scope)
    let sock = inputsOf(b, next, lv).find((x) => x.name === to.in)
    const kind = outKind(a, from.out, next, lv) ?? 'float'
    // A node that works on several kinds turns to the one it is given.
    const data = shapeOf(b.type)?.params.find((p) => p.key === 'data')
    if (sock && typeof sock.kind === 'function' && data?.options?.some((o) => o[0] === kind) && kindOf(sock, valuesOf(b)) !== kind && !lv.links.some((l) => l.to === b.id && l.in !== to.in && typeof inputsOf(b, next, lv).find((x) => x.name === l.in)?.kind === 'function')) {
      next = withLevel(next, scope, { nodes: lv.nodes.map((n) => (n.id === b.id ? { ...n, values: { ...n.values, data: kind } } : n)) })
      sock = inputsOf(levelOf(next, scope).nodes.find((n) => n.id === b.id)!, next, lv).find((x) => x.name === to.in)
    }
    if (sock && b.type !== 'reroute' && !fits(kind, kindOf(sock, valuesOf(levelOf(next, scope).nodes.find((n) => n.id === b.id)!)))) throw new Error(`${sock.label} takes ${KIND_LABELS[kindOf(sock, valuesOf(b))].toLowerCase()}, this gives ${KIND_LABELS[kind].toLowerCase()}.`)
    const kept = levelOf(next, scope).links.filter((l) => !(l.to === to.node && l.in === to.in && !sock?.multi))
    return withLevel(next, scope, { links: [...kept, { from: from.node, out: from.out, to: to.node, in: to.in }] })
  }

  /** Drags a wire from a dot. `lifted` is one taken off an input. */
  const startWire = (e: ReactPointerEvent, loose: Loose, lifted?: GeoGroup['links'][number]): void => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    setMenu(null)
    const links = lifted ? base.links.filter((l) => l !== lifted) : base.links
    if (lifted) setDraft(withLevel(graph, scope, { links }))
    setWire({ ...loose, ...local(e) })
    follow(
      (ev) => setWire({ ...loose, ...local(ev) }),
      (ev) => {
        setWire(null)
        const under = document.elementFromPoint(ev.clientX, ev.clientY), el = under?.closest(loose.out ? '[data-input]' : '[data-output]') as HTMLElement | null
        const node = el?.dataset.node, name = loose.out ? el?.dataset.input : el?.dataset.output
        if (node && name && node !== loose.node) {
          attempt(() => ({ graph: loose.out ? connect(links, { node: loose.node, out: loose.socket }, { node, in: name }) : connect(links, { node, out: name }, { node: loose.node, in: loose.socket }) }), 'Connect nodes')
          setDraft(null)
        } else if (lifted) commit(withLevel(graph, scope, { links }), 'Disconnect nodes')
        else {
          setDraft(null)
          // Dropped in the open: a list of what it fits.
          if (under && area.current?.contains(under) && !under.closest('.nodes__node') && loose.socket !== '+') {
            const r = rect()
            setMenu({ x: ev.clientX - r.left, y: ev.clientY - r.top, loose })
          }
        }
      }
    )
  }
  const onInput = (e: ReactPointerEvent, n: GeoNode, name: string): void => {
    const l = [...base.links].reverse().find((x) => x.to === n.id && x.in === name)
    if (l) return startWire(e, { node: l.from, socket: l.out, out: true, kind: outKind(byId.get(l.from)!, l.out, g, level) ?? 'float' }, l)
    const s = inputsOf(n, g, level).find((x) => x.name === name)
    if (s) startWire(e, { node: n.id, socket: name, out: false, kind: kindOf(s, valuesOf(n)) })
  }
  const onOutput = (e: ReactPointerEvent, n: GeoNode, name: string): void => startWire(e, { node: n.id, socket: name, out: true, kind: name === '+' ? 'float' : outKind(n, name, g, level) ?? 'float' })

  const addDot = (e: ReactMouseEvent, l: GeoGroup['links'][number]): void => {
    const at = local(e), id = freeName('dot', base.nodes.map((n) => n.id))
    change({
      nodes: [...base.nodes, { id, type: 'reroute', x: Math.round(at.x - DOT / 2), y: Math.round(at.y - DOT / 2) }],
      links: [...base.links.filter((x) => JSON.stringify(x) !== JSON.stringify(l)), { from: l.from, out: l.out, to: id, in: 'in' }, { from: id, out: 'out', to: l.to, in: l.in }]
    }, 'Add a dot')
  }

  // ── Adding ──

  const openMenu = (): void => {
    const r = rect(), v = viewRef.current, p = pointer.current
    setMenu(p ? { x: p.x * v.z + v.x, y: p.y * v.z + v.y, loose: null } : { x: r.width / 2 - 130, y: 12, loose: null })
  }

  const add = (p: Pick): void => {
    const at = menu, v = viewRef.current
    setMenu(null)
    if (!at) return
    const loose = at.loose, x = Math.round((at.x - v.x) / v.z - (loose && !loose.out ? NODE_W : 0)), y = Math.round((at.y - v.y) / v.z - (loose ? 40 : 0))
    attempt(() => {
      let next = graph, id: string
      if (p.ready) ({ graph: next, node: id } = addAsGroup(graph, scope, readyGraph(p.ready), x, y))
      else {
        id = freeName(p.type, base.nodes.map((n) => n.id))
        let values: Values | undefined = p.values
        if (p.fresh) {
          const body = freshGroup(graph, p.type)
          next = { ...graph, groups: [...(graph.groups ?? []), body] }
          values = { ...values, group: body.id }
        }
        next = withLevel(next, scope, { nodes: [...base.nodes, { id, type: p.type, x, y, ...(values && Object.keys(values).length ? { values } : {}) }] })
      }
      if (loose) {
        const lv = levelOf(next, scope), n = lv.nodes.find((q) => q.id === id)!, list = loose.out ? inputsOf(n, next, lv) : outputsOf(n, next, lv)
        const s = list.find((q) => q.name === p.socket) ?? list.find((q) => kindOf(q, valuesOf(n)) === loose.kind)
        if (s) next = loose.out ? connect(lv.links, { node: loose.node, out: loose.socket }, { node: id, in: s.name }, next) : connect(lv.links, { node: id, out: s.name }, { node: loose.node, in: loose.socket }, next)
      }
      return { graph: next, pick: [id] }
    }, `Add ${p.label.replace(/ \(new\)$/, '').toLowerCase()}`)
  }

  // ── What the keys do ──

  const removeSelected = (mend: boolean): void => {
    if (frameSel) {
      change({ frames: (base.frames ?? []).filter((f) => f.id !== frameSel) }, 'Delete frame')
      return setFrameSel(null)
    }
    const ids = selected.filter((id) => byId.get(id) && byId.get(id)!.type !== 'group_output')
    if (!ids.length) return
    if (commit((mend ? dissolve : removeNodes)(graph, scope, ids), ids.length > 1 ? 'Delete nodes' : 'Delete node')) setSelected([])
  }
  const paste = (clip: GeoClip | null, dx: number, dy: number, label: string): void => {
    if (clip) attempt(() => {
      const r = pasteNodes(graph, scope, clip, dx, dy)
      return { graph: r.graph, pick: r.ids }
    }, label)
  }
  const pasteHere = (): void => {
    const p = pointer.current, c = clipboard
    if (c) paste(c, p ? p.x - Math.min(...c.nodes.map((n) => n.x)) : 40, p ? p.y - Math.min(...c.nodes.map((n) => n.y)) : 40, 'Paste nodes')
  }
  const mute = (): void => {
    const ids = new Set(selected.filter((id) => !['group_input', 'group_output', 'reroute'].includes(byId.get(id)?.type ?? '')))
    if (!ids.size) return
    const on = base.nodes.some((n) => ids.has(n.id) && n.off)
    change({ nodes: base.nodes.map((n) => {
      if (!ids.has(n.id)) return n
      const { off: _off, ...rest } = n
      return on ? rest : { ...rest, off: true }
    }) }, on ? 'Turn nodes on' : 'Turn nodes off')
  }
  const enter = (n: GeoNode): void => {
    const group = String(n.values?.group ?? '')
    if (g.groups?.some((q) => q.id === group)) setPath([...good, { node: n.id, group }])
  }
  const leave = (): void => setPath(good.slice(0, -1))
  const group = (): void => attempt(() => {
    const r = makeGroup(graph, scope, selected.filter((id) => !['group_input', 'group_output'].includes(byId.get(id)?.type ?? '')), 'Group')
    return { graph: r.graph, pick: [r.node] }
  }, 'Group nodes')
  const ungroup = (): void => {
    const ids = selected.filter((id) => byId.get(id)?.type === 'group')
    if (!ids.length) return setNote('Select a group node to open it back out.')
    attempt(() => ({ graph: ids.reduce((q, id) => openGroup(q, scope, id), graph), pick: [] }), 'Ungroup nodes')
  }
  const tidy = (): void => attempt(() => {
    const lv = { ...base, nodes: base.nodes.map((n) => ({ ...n })) }
    layOut(lv, graph)
    return { graph: withLevel(graph, scope, { nodes: lv.nodes }) }
  }, 'Tidy the graph')

  useEffect(() => {
    const down = (e: PointerEvent): void => {
      active.current = !!section.current?.contains(e.target as Node)
    }
    window.addEventListener('pointerdown', down, true)
    return () => window.removeEventListener('pointerdown', down, true)
  }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.target as HTMLElement)?.closest('input:not([type="checkbox"]), select, textarea, [role="dialog"]')) return
      if (!active.current && e.key !== 'Escape' && !(fixed && section.current?.matches(':hover'))) return
      const ctrl = e.ctrlKey || e.metaKey, k = e.key.toLowerCase(), some = selected.length > 0
      const only = selected.length === 1 ? byId.get(selected[0]) : undefined
      let run: (() => void) | null = null
      if (e.key === 'Escape') run = menu ? () => setMenu(null) : scope ? leave : fixed ? () => setSelected([]) : closeGeoEditor
      else if (e.key === 'Delete' || e.key === 'Backspace' || (!ctrl && k === 'x')) run = some || frameSel ? () => removeSelected(false) : null
      else if (ctrl && k === 'x') run = () => some && removeSelected(true)
      else if (ctrl && k === 'c') run = () => some && (clipboard = copyNodes(graph, scope, selected))
      else if (ctrl && k === 'v') run = pasteHere
      else if (k === 'd' && (ctrl || e.shiftKey)) run = () => some && paste(copyNodes(graph, scope, selected), 40, 40, 'Duplicate nodes')
      else if (ctrl && k === 'a') run = () => setSelected(level.nodes.map((n) => n.id))
      else if ((e.shiftKey && k === 'a') || (!ctrl && e.key === ' ')) run = openMenu
      else if (e.key === 'Home') run = () => frameAll()
      else if (e.key === '.') run = () => frameAll(selected)
      else if (ctrl && e.altKey && k === 'g') run = ungroup
      else if (ctrl && k === 'g') run = group
      else if (ctrl && k === 'j') run = () => some && attempt(() => {
        const r = frameNodes(graph, scope, selected)
        setRenaming(r.id)
        return { graph: r.graph }
      }, 'Frame nodes')
      else if (!ctrl && k === 'm') run = mute
      else if (e.key === 'Tab') run = () => (only && shapeOf(only.type)?.body ? enter(only) : scope && leave())
      if (!run) return
      e.preventDefault()
      e.stopPropagation()
      run()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  })

  // ── Drawing ──

  const curve = (a: Spot, b: Spot): string => {
    const dx = Math.max(30, Math.min(160, Math.abs(b.x - a.x) * 0.5))
    return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`
  }
  const transform = { transform: `translate(${view.x}px, ${view.y}px) scale(${view.z})`, transformOrigin: '0 0' }
  const reportOf = (id: string): GeoResult['reports'][string] | undefined => result?.reports[[...way, id].join('/')]
  const picked = selected.length === 1 ? byId.get(selected[0]) : undefined, told = picked && reportOf(picked.id)
  const wrong = result ? Object.entries(result.reports).filter(([, r]) => r.error).length : 0
  const loosePos = wire && (wire.out ? outAt(wire.node, wire.socket) : inAt(wire.node, wire.socket))

  return (
    <section className="nodes geo" aria-label="Geometry nodes" ref={section} style={{ height }}>
      <div
        className="geo__grip"
        title="Drag to make the editor taller"
        onPointerDown={(e) => {
          e.preventDefault()
          const y0 = e.clientY, h0 = height
          follow((ev) => setHeight(Math.max(180, Math.min(window.innerHeight - 160, h0 + y0 - ev.clientY))), () => undefined)
        }}
      />
      <header className="nodes__bar">
        <strong>Geometry nodes</strong>
        <span className="nodes__crumbs">
          {good.length > 0 && <button type="button" className="nodes__crumb" onClick={() => setPath([])}>{graph.name}</button>}
          {good.slice(0, -1).map((c, i) => (
            <button key={c.node} type="button" className="nodes__crumb" onClick={() => setPath(good.slice(0, i + 1))}>{g.groups?.find((q) => q.id === c.group)?.name}</button>
          ))}
          <input
            key={`${level.id}-${level.name}`}
            className="nodes__group-name"
            aria-label={scope ? 'Group name' : 'Graph name'}
            defaultValue={level.name}
            onBlur={(e) => {
              const t = e.target.value.trim()
              if (t && t !== level.name) commit(scope ? withLevel(graph, scope, { name: t }) : { ...graph, name: t }, 'Rename')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
            }}
          />
          {scope && <button type="button" className="btn btn--ghost" onClick={leave}>Leave group</button>}
        </span>
        {!scope && <span className="nodes__for">on {object.name}</span>}
        {shared.length > 0 && !scope && (
          <button type="button" className="btn btn--ghost" title={`Also used by ${shared.map((u) => u.object.name).join(', ')}. Changes here change them too.`} onClick={() => makeOwn(scene, object, step)}>
            Used {shared.length + 1} times · make its own
          </button>
        )}
        <button type="button" className="btn" onClick={() => (menu ? setMenu(null) : setMenu({ x: 12, y: 12, loose: null }))} aria-expanded={!!menu}>
          <Plus size={14} /> Add node
        </button>
        {note ? <span className="nodes__note" role="alert">{note}</span> : <span className="nodes__hint">Shift+A adds · Shift-drag selects · Ctrl+G groups, Tab opens · M turns off · Home shows all</span>}
        <IconButton small label="Lay the nodes out again" onClick={tidy}><AlignLeft size={14} /></IconButton>
        <IconButton small label={scope ? 'Inputs and outputs of the group' : 'Inputs and outputs'} pressed={ports} onClick={() => setPorts((v) => !v)}><SlidersHorizontal size={14} /></IconButton>
        {!fixed && <IconButton small label="Close the node editor" onClick={closeGeoEditor}><X size={14} /></IconButton>}
      </header>
      <div
        className="nodes__area"
        ref={area}
        data-zoom={view.z}
        onPointerDown={onBackground}
        onPointerMove={(e) => (pointer.current = local(e))}
        onPointerLeave={() => (pointer.current = null)}
        onDoubleClick={(e) => {
          if (e.target === e.currentTarget) openMenu()
        }}
        style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${22 * view.z}px ${22 * view.z}px` }}
      >
        <div className="nodes__layer nodes__layer--frames" style={transform}>
          {(level.frames ?? []).map((f) => {
            const b = frameBox(f.nodes)
            return b && (
              <div key={f.id} className={`nodes__frame${frameSel === f.id ? ' is-selected' : ''}`} data-frame-id={f.id} style={{ left: b.x, top: b.y, width: b.w, height: b.h }}>
                {renaming === f.id ? (
                  <input
                    className="nodes__frame-label nodes__frame-label--edit"
                    autoFocus
                    defaultValue={f.label}
                    aria-label="Frame label"
                    onBlur={(e) => {
                      const label = e.target.value.trim() || 'Frame'
                      setRenaming(null)
                      if (label !== f.label) change({ frames: base.frames!.map((x) => (x.id === f.id ? { ...x, label } : x)) }, 'Rename frame')
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                      if (e.key === 'Escape') setRenaming(null)
                    }}
                  />
                ) : (
                  <div
                    className="nodes__frame-label"
                    title="Drag to move the frame with its nodes · double-click to rename"
                    onPointerDown={(e) => {
                      setFrameSel(f.id)
                      setSelected([])
                      dragNodes(e, f.nodes, true)
                    }}
                    onDoubleClick={() => setRenaming(f.id)}
                  >
                    {f.label || 'Frame'}
                  </div>
                )}
              </div>
            )
          })}
        </div>
        <svg className="nodes__wires" style={transform}>
          {level.links.map((l) => {
            const a = outAt(l.from, l.out), b = inAt(l.to, l.in), from = byId.get(l.from)
            if (!a || !b || !from) return null
            const near = selected.includes(l.from) || selected.includes(l.to)
            return <path key={`${l.from}.${l.out}>${l.to}.${l.in}`} data-link={`${l.from}.${l.out}>${l.to}.${l.in}`} d={curve(a, b)} className={`nodes__wire geo-wire geo-kind--${outKind(from, l.out, g, level) ?? 'float'}${near ? ' is-near' : ''}`} onDoubleClick={(e) => addDot(e, l)} />
          })}
          {wire && loosePos && <path d={wire.out ? curve(loosePos, wire) : curve(wire, loosePos)} className="nodes__wire nodes__wire--live" />}
        </svg>
        <div className="nodes__layer" style={transform}>
          {level.nodes.map((n) => (
            <GeoNodeBox
              key={n.id}
              node={n}
              graph={g}
              level={level}
              scene={scene}
              object={object.id}
              linked={linked}
              height={size(n).h}
              report={reportOf(n.id)}
              selected={selected.includes(n.id)}
              shown={!!eye && eye.node === n.id && eye.path.join('/') === way.join('/')}
              canShow={n.type !== 'group_output' && makes(n)}
              onDown={(e) => onNode(e, n)}
              onInput={(e, s) => onInput(e, n, s)}
              onOutput={(e, s) => onOutput(e, n, s)}
              onLook={() => look(n)}
              onOpen={() => enter(n)}
              onLabel={(label) => change({ nodes: base.nodes.map((x) => {
                if (x.id !== n.id) return x
                const { label: _was, ...rest } = x
                return label ? { ...rest, label } : rest
              }) }, 'Rename node')}
              sink={(key, label) => sink(n.id, key, `Change ${label.toLowerCase()}`)}
            />
          ))}
        </div>
        {box && <div className="nodes__box" style={{ left: Math.min(box.a.x, box.b.x) * view.z + view.x, top: Math.min(box.a.y, box.b.y) * view.z + view.y, width: Math.abs(box.b.x - box.a.x) * view.z, height: Math.abs(box.b.y - box.a.y) * view.z }} />}
        {menu && <AddMenu x={menu.x} y={menu.y} graph={g} level={level} loose={menu.loose} onPick={add} onClose={() => setMenu(null)} />}
        {ports && <Ports key={scope ?? ''} graph={graph} scope={scope} scene={scene} onChange={(next, label) => commit(next, label)} />}
      </div>
      <footer className="geo__foot">
        <span className="geo__told" title={picked ? shapeOf(picked.type)?.note : undefined}>
          {picked ? (
            <>
              <b>{picked.label ?? shapeOf(picked.type)?.label}</b> {told?.error ? <em>{told.error}</em> : told?.warnings?.length ? <em>{told.warnings[0]}</em> : told?.counts ? countsLine(told.counts) : shapeOf(picked.type)?.note}
              {told && !told.error && ` · ${msLine(told.ms)}`}
            </>
          ) : result ? (
            <>
              {countsLine(result.counts)} · {msLine(result.ms)}
              {wrong > 0 && <em> · {wrong} {wrong === 1 ? 'node needs' : 'nodes need'} attention</em>}
            </>
          ) : 'Nothing made yet'}
        </span>
        {pending && <span className="geo__busy">Working…</span>}
        {eye && <button type="button" className="nodes__crumb geo__eye" onClick={() => setEye(null)}>Showing one node · show the result</button>}
        <span className="geo__zoom" aria-label="Zoom">{Math.round(view.z * 100)}%</span>
      </footer>
    </section>
  )
}

const plain = (err: unknown): string => {
  const m = err instanceof Error ? err.message : String(err)
  // The place in the file means nothing here.
  return m.replace(/^(graph|groups\[\d+\])(\.\w+(\[\d+\])?)*:? ?/, '').replace(/^./, (c) => c.toUpperCase())
}
const many = (n: number, one: string, more: string): string => (n ? `${n.toLocaleString('en')} ${n === 1 ? one : more}` : '')
export const countsLine = (c: GeoResult['counts']): string =>
  [many(c.faces, 'face', 'faces'), many(c.curves, 'curve', 'curves'), many(c.loose, 'point', 'points'), many(c.copies, 'copy', 'copies')].filter(Boolean).join(' · ') || 'Nothing'
export const msLine = (ms: number): string => (ms < 1 ? 'under 1 ms' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`)

/** How far a new slider goes: as far as the socket allows, or a few times what it holds now. */
function sliderRange(kind: Kind, now: number, min?: number, max?: number): { min?: number; max?: number } {
  if (kind !== 'float' && kind !== 'int') return {}
  const far = Math.max(Math.abs(now) * 4, kind === 'int' ? 10 : 1), top = Number((Math.ceil(far / 10 ** Math.floor(Math.log10(far))) * 10 ** Math.floor(Math.log10(far))).toPrecision(2))
  return { min: min ?? (now < 0 ? -top : 0), max: max ?? top }
}

/** A new group or loop body: geometry goes straight through, ready for nodes in between. */
function freshGroup(g: GeoGraph, type: string): GeoGroup {
  const names: Record<string, string> = { repeat: 'Repeated', simulate: 'Simulation', for_each: 'Each piece', group: 'Group' }
  const extra: Record<string, GeoPort[]> = {
    repeat: [{ name: 'Iteration', kind: 'int', default: 0 }],
    simulate: [{ name: 'Delta', kind: 'float', default: 0 }, { name: 'Frame', kind: 'int', default: 0 }],
    for_each: [{ name: 'Index', kind: 'int', default: 0 }, { name: 'Position', kind: 'vector', default: [0, 0, 0] }, { name: 'Normal', kind: 'vector', default: [0, 0, 0] }]
  }
  const own = type === 'for_each' ? 'Element' : 'Geometry', title = names[type] ?? 'Group', geometry: Kind = 'geometry'
  return {
    id: freeName(type === 'for_each' ? 'each' : type, (g.groups ?? []).map((q) => q.id)), name: freeName(title, (g.groups ?? []).map((q) => q.name)),
    inputs: [{ name: own, kind: geometry }, ...(extra[type] ?? [])], outputs: [{ name: 'Geometry', kind: geometry }],
    nodes: [{ id: 'in', type: 'group_input', x: 0, y: 0 }, { id: 'out', type: 'group_output', x: NODE_W * 2 + 120, y: 0 }], links: [{ from: 'in', out: own, to: 'out', in: 'Geometry' }]
  }
}
