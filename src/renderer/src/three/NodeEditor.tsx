// The material node editor: a panel over the canvas that shows the selected
// object's node graph (three/nodes.ts) as boxes and wires. Drag a box by its
// title, drag from an output dot to an input dot to connect, drag a wire off
// an input to disconnect. Shift-drag on the background box-selects, the wheel
// zooms about the pointer, Home frames everything. Ctrl+C / Ctrl+V copy and
// paste, Shift+D duplicates, Ctrl+J frames the selection, Ctrl+G groups it,
// Tab opens a group and Ctrl+Alt+G opens one back out. Every change is one
// undo step and the object updates at once (live while a number is scrubbed);
// each box shows what it makes.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { create } from 'zustand'
import { Plus, Trash2, X } from 'lucide-react'
import { useEditor } from '../hooks/useEditor'
import { IconButton } from '../ui/kit'
import {
  cleanGraph, emptyGraph, graphFromStack, GraphEval, groupInputs, groupMap, NODE_DEFS, nodeDef, nodeInputs, outputKind, param,
  type EvalContext, type GraphLevel, type GraphNode, type InputDef, type NodeGraph, type NodeGroupDef, type ParamDef, type SocketKind
} from './nodes'
import { copyNodes, frameNodes, freeId, groupNodes, levelOf, pasteNodes, removeNodes, setFrame, ungroupNode, withLevel, type NodeClip } from './node-edit'
import { resolveMaterial } from './materials'
import { useSpace } from './space/state'
import { closeGeoEditor } from './geo/open'
import { graphContext } from './paint'
import { addPictureCanvas, onPictureReady } from './pictures'
import { decodeImage } from '../engine/io'
import type { SceneLayer } from './scene-layer'
import { allScenes, commitSceneEdit, sceneEdit } from './state'
import type { MaterialData, ObjectData } from './types'

interface NodeEditorState {
  objectId: string | null
}

export const useNodeEditor = create<NodeEditorState>(() => ({ objectId: null }))

/** Opens the editor on an object; a material without a graph gets one made from its texture stack (one undo step). */
export function openNodeEditor(scene: SceneLayer, object: ObjectData): void {
  if (!object.material?.nodes) {
    const p = resolveMaterial(object)
    const textures = object.material?.textures ?? []
    const nodes = textures.length ? graphFromStack(textures, object.color, p.roughness, p.metalness) : emptyGraph()
    const material: MaterialData = { ...(object.material ?? {}), nodes: cleanGraph(nodes, (c) => c) }
    delete material.textures
    sceneEdit(scene, 'Use material nodes', () => scene.updateObject(object.id, { material }))
  }
  closeGeoEditor()
  useNodeEditor.setState({ objectId: object.id })
}

export const closeNodeEditor = (): void => useNodeEditor.setState({ objectId: null })

/** Copied nodes, shared by every object's graph. */
let clipboard: NodeClip | null = null

const W = 184
const HEAD = 26
const ROW = 22
const PREVIEW = 56
const PREVIEW_PX = 48
/** A reroute's dot. */
const DOT = 16
const ZOOM_MIN = 0.25
const ZOOM_MAX = 2
/** Room around a frame's nodes, and its label. */
const FRAME_PAD = 16
const FRAME_LABEL = 24

function find(id: string | null): { scene: SceneLayer; object: ObjectData } | null {
  if (!id) return null
  for (const scene of allScenes()) {
    const object = scene.objects.find((o) => o.id === id)
    if (object) return { scene, object }
  }
  return null
}

/** Where a node's sockets are, relative to the node. */
function inputY(i: number): number {
  return HEAD + 6 + i * ROW + ROW / 2
}
const OUTPUT_Y = HEAD / 2

/** Settings shown on the box: those whose input isn't wired (a wired input has no use for its constant). */
function shownParams(n: GraphNode, linked?: Set<string>): ParamDef[] {
  const def = nodeDef(n.type)!
  if (n.type === 'group') return []
  if (n.type === 'group_input') {
    const colour = param<string>(n, 'kind') === 'color'
    return def.params.filter((p) => (p.key === 'value' ? !colour : p.key === 'color' ? colour : true))
  }
  return def.params.filter((p) => !linked?.has(`${n.id}.${p.key}`))
}

/** A node's box size in graph pixels (heights as laid out; previews included). */
function nodeSize(n: GraphNode, groups: Map<string, NodeGroupDef>, linked?: Set<string>): { w: number; h: number } {
  if (n.type === 'reroute') return { w: DOT, h: DOT }
  const rows = nodeInputs(n, groups).length + shownParams(n, linked).length + (n.type === 'group' ? 1 : 0)
  return { w: W, h: HEAD + 6 + rows * ROW + PREVIEW + 14 }
}

function socketIn(n: GraphNode, i: number): { x: number; y: number } {
  return n.type === 'reroute' ? { x: n.x, y: n.y + DOT / 2 } : { x: n.x, y: n.y + inputY(i) }
}

function socketOut(n: GraphNode): { x: number; y: number } {
  return n.type === 'reroute' ? { x: n.x + DOT, y: n.y + DOT / 2 } : { x: n.x + W, y: n.y + OUTPUT_Y }
}

/** A frame's box around its nodes, graph pixels; null if it has none here. */
function frameBox(nodes: GraphNode[], groups: Map<string, NodeGroupDef>): { x: number; y: number; w: number; h: number } | null {
  if (!nodes.length) return null
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const n of nodes) {
    const s = nodeSize(n, groups)
    x0 = Math.min(x0, n.x)
    y0 = Math.min(y0, n.y)
    x1 = Math.max(x1, n.x + s.w)
    y1 = Math.max(y1, n.y + s.h)
  }
  return { x: x0 - FRAME_PAD, y: y0 - FRAME_PAD - FRAME_LABEL, w: x1 - x0 + FRAME_PAD * 2, h: y1 - y0 + FRAME_PAD * 2 + FRAME_LABEL }
}

export function NodeEditor(): ReactNode {
  useEditor('layers', 'history')
  const objectId = useNodeEditor((s) => s.objectId)
  const found = find(objectId)
  const graph = found?.object.material?.nodes ?? null
  useEffect(() => {
    if (objectId && !graph) closeNodeEditor()
  }, [objectId, graph])
  if (!found || !graph) return null
  return <GraphView key={found.object.id} scene={found.scene} object={found.object} graph={graph} />
}

interface View {
  x: number
  y: number
  z: number
}

function GraphView({ scene, object, graph }: { scene: SceneLayer; object: ObjectData; graph: NodeGraph }): ReactNode {
  // A draft while dragging, so the scene changes once, at the end.
  const [draft, setDraft] = useState<NodeGraph | null>(null)
  const g = draft ?? graph
  // The groups being edited, outermost first; empty for the material's own graph.
  const [path, setPath] = useState<string[]>([])
  const groups = useMemo(() => groupMap(g), [g])
  const scope = path.length && groups.has(path[path.length - 1]) ? path[path.length - 1] : null
  const level: GraphLevel = levelOf(g, scope)
  const base: GraphLevel = levelOf(graph, scope)
  const [view, setViewState] = useState<View>({ x: 0, y: 0, z: 1 })
  const viewRef = useRef(view)
  const setView = (v: View): void => {
    viewRef.current = v
    setViewState(v)
  }
  const [selected, setSelected] = useState<string[]>([])
  const [frameSel, setFrameSel] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [wire, setWire] = useState<{ from: string; x: number; y: number } | null>(null)
  const [box, setBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null)
  const [menu, setMenu] = useState(false)
  const [note, setNote] = useState('')
  // In the 3D space's Shading tab it is part of the window, and stays.
  const fixed = useSpace((s) => s.open && s.tab === 'shading')
  const area = useRef<HTMLDivElement>(null)
  const section = useRef<HTMLElement>(null)
  // Keys act on the editor once it was last clicked in (it starts so).
  const active = useRef(true)
  const pointer = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    if (path.length && !scope) setPath([])
  }, [path.length, scope])
  useEffect(() => {
    setSelected([])
    setFrameSel(null)
  }, [scope])

  const commit = (next: NodeGraph, label: string): boolean => {
    setDraft(null)
    let clean: NodeGraph
    try {
      clean = cleanGraph(next, (c) => c)
    } catch (err) {
      setNote((err as Error).message)
      return false
    }
    setNote('')
    sceneEdit(scene, label, () => scene.updateObject(object.id, { material: { ...(object.material ?? {}), nodes: clean } }))
    return true
  }
  /** Commits a change to the level being edited. */
  const commitLevel = (next: GraphLevel, label: string): boolean => commit(withLevel(graph, scope, next), label)

  // Live edits (scrubbing a number): the object follows each frame, one undo step at the end.
  const live = useRef<{ before: string; pending: NodeGraph | null; raf: number } | null>(null)
  const liveStart = (): void => {
    live.current = { before: scene.snapshot(), pending: null, raf: 0 }
  }
  const liveTo = (next: NodeGraph): void => {
    setDraft(next)
    const l = live.current
    if (!l) return
    l.pending = next
    if (l.raf) return
    l.raf = requestAnimationFrame(() => {
      l.raf = 0
      if (!l.pending || live.current !== l) return
      scene.updateObject(object.id, { material: { ...(object.material ?? {}), nodes: l.pending } })
      l.pending = null
    })
  }
  const liveEnd = (next: NodeGraph | null, label: string): void => {
    const l = live.current
    live.current = null
    setDraft(null)
    if (!l) return
    if (l.raf) cancelAnimationFrame(l.raf)
    let clean = graph
    if (next) {
      try {
        clean = cleanGraph(next, (c) => c)
        setNote('')
      } catch (err) {
        setNote((err as Error).message)
      }
    }
    scene.updateObject(object.id, { material: { ...(object.material ?? {}), nodes: clean } })
    commitSceneEdit(scene, label, l.before)
  }

  const linked = useMemo(() => new Set(level.links.map((l) => `${l.to}.${l.input}`)), [level])
  // Previews read the object's shape (edges, occlusion) and pictures, at preview size.
  const drawn = scene.objectMesh(object.id)
  const sizeKey = `${Math.round(object.size.w)}x${Math.round(object.size.h)}x${Math.round(object.size.d)}`
  const ctx = useMemo(
    () => (drawn ? graphContext(object, drawn.geometry, drawn.key, PREVIEW_PX) : {}),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [drawn?.key, sizeKey]
  )
  const byId = useMemo(() => new Map(level.nodes.map((n) => [n.id, n])), [level])
  // What the previews evaluate: inside a group, the group on its own (its inputs at their own values).
  const evalGraph: NodeGraph = useMemo(() => (scope ? { nodes: level.nodes, links: level.links, groups: g.groups } : g), [scope, level, g])
  const kindOf = (id: string): SocketKind => outputKind(level, id, groups) ?? 'value'

  const areaRect = (): DOMRect => area.current!.getBoundingClientRect()
  const toLocal = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const r = areaRect()
    const v = viewRef.current
    return { x: (e.clientX - r.left - v.x) / v.z, y: (e.clientY - r.top - v.y) / v.z }
  }

  // Zoom about the pointer with the wheel. A native listener, so the page doesn't scroll.
  useEffect(() => {
    const el = area.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      const v = viewRef.current
      const z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, v.z * Math.exp(-e.deltaY * 0.0015)))
      const px = e.clientX - r.left, py = e.clientY - r.top
      setView({ z, x: px - ((px - v.x) * z) / v.z, y: py - ((py - v.y) * z) / v.z })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const frameAll = (): void => {
    if (!level.nodes.length || !area.current) return
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const n of level.nodes) {
      const s = nodeSize(n, groups, linked)
      x0 = Math.min(x0, n.x)
      y0 = Math.min(y0, n.y)
      x1 = Math.max(x1, n.x + s.w)
      y1 = Math.max(y1, n.y + s.h)
    }
    for (const f of level.frames ?? []) {
      const b = frameBox(f.nodes.map((id) => byId.get(id)!).filter(Boolean), groups)
      if (b) {
        x0 = Math.min(x0, b.x)
        y0 = Math.min(y0, b.y)
      }
    }
    const r = areaRect()
    const z = Math.max(ZOOM_MIN, Math.min(1, Math.min((r.width - 60) / (x1 - x0), (r.height - 60) / (y1 - y0))))
    setView({ z, x: r.width / 2 - ((x0 + x1) / 2) * z, y: r.height / 2 - ((y0 + y1) / 2) * z })
  }

  // The background: drag to pan, Shift-drag to box select (Ctrl+Shift adds to the selection).
  const onBackground = (e: ReactPointerEvent): void => {
    if (e.target !== e.currentTarget && !(e.target as Element).classList.contains('nodes__frame')) return
    setMenu(false)
    setFrameSel(null)
    if (e.shiftKey) {
      e.preventDefault()
      const start = toLocal(e)
      const keep = e.ctrlKey || e.metaKey ? selected : []
      setBox({ x0: start.x, y0: start.y, x1: start.x, y1: start.y })
      let last = start
      const c0 = { x: e.clientX, y: e.clientY }
      let c1 = c0
      const move = (ev: PointerEvent): void => {
        last = toLocal(ev)
        c1 = { x: ev.clientX, y: ev.clientY }
        setBox({ x0: start.x, y0: start.y, x1: last.x, y1: last.y })
      }
      const up = (): void => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        setBox(null)
        // Hit-tested against the boxes as drawn, so what the rectangle touches on screen is what is picked.
        const x0 = Math.min(c0.x, c1.x), x1 = Math.max(c0.x, c1.x), y0 = Math.min(c0.y, c1.y), y1 = Math.max(c0.y, c1.y)
        const hit = level.nodes.filter((n) => {
          const el = area.current?.querySelector(`[data-node-id="${CSS.escape(n.id)}"]`)
          if (!el) return false
          const r = el.getBoundingClientRect()
          return r.left < x1 && r.right > x0 && r.top < y1 && r.bottom > y0
        })
        setSelected([...new Set([...keep, ...hit.map((n) => n.id)])])
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      return
    }
    setSelected([])
    const v0 = viewRef.current
    const start = { x: e.clientX, y: e.clientY }
    const move = (ev: PointerEvent): void => setView({ ...viewRef.current, x: v0.x + ev.clientX - start.x, y: v0.y + ev.clientY - start.y })
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  /** After a move: a node dropped in a frame joins it; one dragged out of its frame leaves. */
  const refit = (next: NodeGraph, moved: Set<string>): NodeGraph => {
    let out = next
    const lv = levelOf(next, scope)
    const nodes = new Map(lv.nodes.map((n) => [n.id, n]))
    for (const id of moved) {
      const n = nodes.get(id)
      if (!n) continue
      const s = nodeSize(n, groups)
      const cx = n.x + s.w / 2, cy = n.y + s.h / 2
      const frames = levelOf(out, scope).frames ?? []
      const inside = (f: { nodes: string[] }): boolean => {
        const b = frameBox(f.nodes.filter((m) => !moved.has(m)).map((m) => nodes.get(m)!).filter(Boolean), groups)
        return !!b && cx > b.x && cx < b.x + b.w && cy > b.y && cy < b.y + b.h
      }
      const current = frames.find((f) => f.nodes.includes(id))
      // Moved along with all its frame's nodes, or still inside: it stays.
      if (current && (current.nodes.every((m) => moved.has(m)) || inside(current))) continue
      const target = frames.find((f) => f !== current && f.nodes.some((m) => !moved.has(m)) && inside(f))
      if (current || target) out = setFrame(out, scope, id, target?.id ?? null)
    }
    return out
  }

  /** Drags nodes by `ids` (all of them together) from a pointer press. */
  const dragNodes = (e: ReactPointerEvent, ids: string[], label: string, frameMove = false, onClick?: () => void): void => {
    e.preventDefault()
    const start = { x: e.clientX, y: e.clientY }
    const set = new Set(ids)
    let moved: NodeGraph | null = null
    const move = (ev: PointerEvent): void => {
      // A press that wobbles a pixel or two is still a click.
      if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 3) return
      const z = viewRef.current.z
      const dx = (ev.clientX - start.x) / z, dy = (ev.clientY - start.y) / z
      moved = withLevel(graph, scope, { ...base, nodes: base.nodes.map((n) => (set.has(n.id) ? { ...n, x: Math.round(n.x + dx), y: Math.round(n.y + dy) } : n)) })
      setDraft(moved)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (moved) commit(frameMove ? moved : refit(moved, set), label)
      else onClick?.()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const startMove = (e: ReactPointerEvent, node: GraphNode): void => {
    if ((e.target as Element).closest('button, input, select')) return
    if ((e.target as Element).closest('.nodes__socket')) return
    setFrameSel(null)
    if (e.shiftKey) {
      // Shift-click adds a node to the selection, or takes it out.
      setSelected((s) => (s.includes(node.id) ? s.filter((x) => x !== node.id) : [...s, node.id]))
      return
    }
    const ids = selected.includes(node.id) ? selected : [node.id]
    if (!selected.includes(node.id)) setSelected([node.id])
    // Dragging one of several selected nodes moves them all; a click without a drag picks just it.
    dragNodes(e, ids, ids.length > 1 ? 'Move nodes' : 'Move node', false, () => setSelected([node.id]))
  }

  /** Drags a wire from `from`'s output; dropped on an input, it connects. `without` is a link lifted off an input. */
  const startWire = (e: ReactPointerEvent, from: string, without?: { to: string; input: string }): void => {
    e.preventDefault()
    e.stopPropagation()
    const lifted: GraphLevel = without ? { ...base, links: base.links.filter((l) => !(l.to === without.to && l.input === without.input)) } : base
    if (without) setDraft(withLevel(graph, scope, lifted))
    setWire({ from, ...toLocal(e) })
    const move = (ev: PointerEvent): void => setWire({ from, ...toLocal(ev) })
    const up = (ev: PointerEvent): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setWire(null)
      const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('[data-input]') as HTMLElement | null
      const to = el?.dataset.node, input = el?.dataset.input
      if (to && input && to !== from) {
        commitLevel({ ...lifted, links: [...lifted.links.filter((l) => !(l.to === to && l.input === input)), { from, to, input }] }, 'Connect nodes')
      } else if (without) {
        commitLevel(lifted, 'Disconnect nodes')
      } else {
        setDraft(null)
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const onInput = (e: ReactPointerEvent, node: GraphNode, input: string): void => {
    const l = base.links.find((x) => x.to === node.id && x.input === input)
    if (l) startWire(e, l.from, { to: node.id, input })
  }

  /** Where new nodes go: the middle of what the view shows. */
  const viewMiddle = (): { x: number; y: number } => {
    const r = areaRect()
    const v = viewRef.current
    return { x: Math.round((r.width / 2 - v.x) / v.z - W / 2), y: Math.round((r.height / 3 - v.y) / v.z) }
  }

  const addNode = (type: string, params?: Record<string, unknown>, label?: string): void => {
    setMenu(false)
    const id = freeId(type, new Set(base.nodes.map((n) => n.id)))
    const at = viewMiddle()
    let extra = params
    if (type === 'group_input') {
      // Each input needs its own name.
      const names = new Set(base.nodes.filter((n) => n.type === 'group_input').map((n) => String(param<string>(n, 'name'))))
      let k = 1
      while (names.has(`in${k}`)) k++
      extra = { name: `in${k}` }
    }
    const node: GraphNode = { id, type, x: at.x, y: at.y, ...(extra ? { params: extra } : {}) }
    if (commitLevel({ ...base, nodes: [...base.nodes, node] }, `Add ${label ?? nodeDef(type)!.label.toLowerCase()} node`)) setSelected([id])
  }

  const removeSelected = (): void => {
    if (frameSel) {
      commitLevel({ ...base, frames: (base.frames ?? []).filter((f) => f.id !== frameSel) }, 'Delete frame')
      setFrameSel(null)
      return
    }
    const ids = selected.filter((id) => {
      const t = byId.get(id)?.type
      return t && t !== 'output' && t !== 'group_output'
    })
    if (!ids.length) return
    commit(removeNodes(graph, scope, ids), ids.length > 1 ? 'Delete nodes' : 'Delete node')
    setSelected([])
  }

  const removeNode = (id: string): void => {
    if (byId.get(id)?.type === 'output') return
    commit(removeNodes(graph, scope, [id]), 'Delete node')
    setSelected((s) => s.filter((x) => x !== id))
  }

  const setParam = (node: GraphNode, key: string, value: unknown, label = 'Change node'): void => {
    commitLevel({ ...base, nodes: base.nodes.map((n) => (n.id === node.id ? { ...n, params: { ...(n.params ?? {}), [key]: value } } : n)) }, label)
  }
  const withParam = (node: GraphNode, key: string, value: unknown): NodeGraph =>
    withLevel(graph, scope, { ...base, nodes: base.nodes.map((n) => (n.id === node.id ? { ...n, params: { ...(n.params ?? {}), [key]: value } } : n)) })

  const copy = (): boolean => {
    const clip = copyNodes(graph, scope, selected)
    if (clip) clipboard = clip
    return !!clip
  }
  const paste = (clip: NodeClip, dx: number, dy: number, label: string): void => {
    try {
      const { graph: next, ids } = pasteNodes(graph, scope, clip, dx, dy)
      if (commit(next, label)) setSelected(ids)
    } catch (err) {
      setNote((err as Error).message)
    }
  }
  const pasteHere = (): void => {
    if (!clipboard) return
    // At the pointer when it is over the editor, else a step down and right of where they were copied.
    const xs = clipboard.nodes.map((n) => n.x), ys = clipboard.nodes.map((n) => n.y)
    const p = pointer.current
    if (p) paste(clipboard, Math.round(p.x - Math.min(...xs)), Math.round(p.y - Math.min(...ys)), 'Paste nodes')
    else paste(clipboard, 40, 40, 'Paste nodes')
  }
  const duplicate = (): void => {
    const clip = copyNodes(graph, scope, selected)
    if (clip) paste(clip, 40, 40, 'Duplicate nodes')
  }
  const groupSelected = (): void => {
    try {
      const { graph: next, node } = groupNodes(graph, scope, selected)
      if (commit(next, 'Group nodes')) setSelected([node])
    } catch (err) {
      setNote((err as Error).message)
    }
  }
  const ungroupSelected = (): void => {
    const ids = selected.filter((id) => byId.get(id)?.type === 'group')
    if (!ids.length) return setNote('Select a group node to ungroup.')
    try {
      let next = graph
      const made: string[] = []
      for (const id of ids) {
        const r = ungroupNode(next, scope, id)
        next = r.graph
        made.push(...r.ids)
      }
      if (commit(next, 'Ungroup nodes')) setSelected(made)
    } catch (err) {
      setNote((err as Error).message)
    }
  }
  const enterGroup = (node: GraphNode): void => {
    const ref = String(node.params?.group ?? '')
    if (!groups.has(ref)) return
    setPath((p) => [...p.filter((x) => groups.has(x)), ref])
    setView({ x: 0, y: 0, z: 1 })
  }
  const leaveGroup = (): void => setPath((p) => p.slice(0, -1))
  const frameSelected = (): void => {
    try {
      const { graph: next, id } = frameNodes(graph, scope, selected)
      if (commit(next, 'Frame nodes')) {
        setFrameSel(id)
        setRenaming(id)
      }
    } catch (err) {
      setNote((err as Error).message)
    }
  }

  useEffect(() => {
    const onDown = (e: PointerEvent): void => {
      active.current = !!section.current?.contains(e.target as Node)
    }
    window.addEventListener('pointerdown', onDown, true)
    return () => window.removeEventListener('pointerdown', onDown, true)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.target as HTMLElement)?.closest('input, select, textarea')) return
      const ctrl = e.ctrlKey || e.metaKey
      const k = e.key.toLowerCase()
      const eat = (): void => {
        e.preventDefault()
        e.stopPropagation()
      }
      if (e.key === 'Escape') {
        eat()
        if (scope) leaveGroup()
        else if (!fixed) closeNodeEditor()
        return
      }
      if (!active.current && !(fixed && section.current?.matches(':hover'))) return
      if ((e.key === 'Delete' || e.key === 'Backspace') && (selected.length || frameSel)) {
        eat()
        removeSelected()
      } else if (ctrl && k === 'c' && selected.length) {
        eat()
        copy()
      } else if (ctrl && k === 'v' && clipboard) {
        eat()
        pasteHere()
      } else if ((ctrl && k === 'd') || (e.shiftKey && !ctrl && k === 'd')) {
        if (!selected.length) return
        eat()
        duplicate()
      } else if (ctrl && k === 'a') {
        eat()
        setSelected(level.nodes.map((n) => n.id))
      } else if (e.key === 'Home') {
        eat()
        frameAll()
      } else if (ctrl && e.altKey && k === 'g') {
        eat()
        ungroupSelected()
      } else if (ctrl && k === 'g') {
        eat()
        groupSelected()
      } else if (ctrl && k === 'j') {
        eat()
        frameSelected()
      } else if (e.key === 'Tab') {
        eat()
        const only = selected.length === 1 ? byId.get(selected[0]) : undefined
        if (only?.type === 'group') enterGroup(only)
        else if (scope) leaveGroup()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  })

  // Wires as curves from an output (right side) to an input (left side).
  const curve = (x1: number, y1: number, x2: number, y2: number): string => {
    const dx = Math.max(40, Math.abs(x2 - x1) * 0.5)
    return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`
  }
  const wires = level.links.flatMap((l) => {
    const a = byId.get(l.from), b = byId.get(l.to)
    if (!a || !b) return []
    const i = nodeInputs(b, groups).findIndex((s) => s.name === l.input)
    if (i < 0) return []
    const p = socketOut(a), q = socketIn(b, i)
    return [{ key: `${l.from}>${l.to}.${l.input}`, link: l, d: curve(p.x, p.y, q.x, q.y), mid: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }, kind: kindOf(l.from) }]
  })

  /** Double-clicking a wire puts a reroute dot on it. */
  const insertReroute = (e: ReactMouseEvent, l: { from: string; to: string; input: string }): void => {
    const at = toLocal(e)
    const id = freeId('reroute', new Set(base.nodes.map((n) => n.id)))
    commitLevel(
      {
        ...base,
        nodes: [...base.nodes, { id, type: 'reroute', x: Math.round(at.x - DOT / 2), y: Math.round(at.y - DOT / 2) }],
        links: [...base.links.filter((x) => !(x.to === l.to && x.input === l.input)), { from: l.from, to: id, input: 'in' }, { from: id, to: l.to, input: l.input }]
      },
      'Add reroute'
    )
  }

  const menuGroups = ['Input', 'Texture', 'Shape', 'Colour', 'Maths', 'Layout'] as const
  const transform = { transform: `translate(${view.x}px, ${view.y}px) scale(${view.z})`, transformOrigin: '0 0' }
  const scopeDef = scope ? groups.get(scope) : undefined
  const frameLabel = (id: string, label: string): void => {
    setRenaming(null)
    const f = base.frames?.find((x) => x.id === id)
    if (!f || f.label === label) return
    commitLevel({ ...base, frames: base.frames!.map((x) => (x.id === id ? { ...x, label } : x)) }, 'Rename frame')
  }
  const renameGroup = (name: string): void => {
    const d = scope ? graph.groups?.find((x) => x.id === scope) : undefined
    if (!d || !name.trim() || d.name === name.trim()) return
    commit({ ...graph, groups: graph.groups!.map((x) => (x.id === scope ? { ...x, name: name.trim() } : x)) }, 'Rename group')
  }

  return (
    <section className="nodes" aria-label="Material nodes" ref={section}>
      <header className="nodes__bar">
        <strong>Material nodes</strong>
        <span className="nodes__for">{object.name ?? object.id}</span>
        {scopeDef && (
          <span className="nodes__crumbs">
            <button type="button" className="nodes__crumb" onClick={() => setPath([])}>
              Material
            </button>
            {path.slice(0, -1).map((id, i) => (
              <button key={id} type="button" className="nodes__crumb" onClick={() => setPath(path.slice(0, i + 1))}>
                {groups.get(id)?.name ?? id}
              </button>
            ))}
            <input
              key={scopeDef.id + scopeDef.name}
              className="nodes__group-name"
              aria-label="Group name"
              defaultValue={scopeDef.name}
              onBlur={(e) => renameGroup(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              }}
            />
            <button type="button" className="btn btn--ghost" onClick={leaveGroup}>
              Leave group
            </button>
          </span>
        )}
        <div className="nodes__add">
          <button type="button" className="btn" onClick={() => setMenu((m) => !m)} aria-expanded={menu}>
            <Plus size={14} /> Add node
          </button>
          {menu && (
            <div className="nodes__menu" role="menu">
              {menuGroups.map((grp) => (
                <div key={grp} className="nodes__menu-group">
                  <span>{grp}</span>
                  {NODE_DEFS.filter((d) => d.group === grp)
                    .filter((d) => d.type !== 'group')
                    .filter((d) => (d.type === 'group_input' ? !!scope : d.type === 'group_output' ? !!scope && !base.nodes.some((n) => n.type === 'group_output') : true))
                    .map((d) => (
                      <button key={d.type} type="button" role="menuitem" title={d.note} onClick={() => addNode(d.type)}>
                        {d.label}
                      </button>
                    ))}
                  {grp === 'Layout' &&
                    [...groups.values()]
                      .filter((d) => d.id !== scope)
                      .map((d) => (
                        <button key={d.id} type="button" role="menuitem" title="A group node for this group" onClick={() => addNode('group', { group: d.id }, 'group')}>
                          {d.name}
                        </button>
                      ))}
                  {grp === 'Layout' && (
                    <button type="button" role="menuitem" title="A labelled box around the selected nodes (Ctrl+J)" disabled={!selected.length} onClick={() => { setMenu(false); frameSelected() }}>
                      Frame selected
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
        {note && <span className="nodes__note" role="alert">{note}</span>}
        <span className="nodes__hint">Shift-drag selects · wheel zooms · Home frames all · Ctrl+G groups, Tab opens</span>
        {!fixed && (
          <IconButton small label="Close the node editor" onClick={closeNodeEditor}>
            <X size={14} />
          </IconButton>
        )}
      </header>
      <div
        className="nodes__area"
        ref={area}
        data-zoom={view.z}
        onPointerDown={onBackground}
        onPointerMove={(e) => (pointer.current = toLocal(e))}
        onPointerLeave={() => (pointer.current = null)}
        style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${22 * view.z}px ${22 * view.z}px` }}
      >
        <div className="nodes__layer nodes__layer--frames" style={transform}>
          {(level.frames ?? []).map((f) => {
            const b = frameBox(f.nodes.map((id) => byId.get(id)!).filter(Boolean), groups)
            if (!b) return null
            return (
              <div key={f.id} className={`nodes__frame${frameSel === f.id ? ' is-selected' : ''}`} data-frame-id={f.id} style={{ left: b.x, top: b.y, width: b.w, height: b.h }}>
                {renaming === f.id ? (
                  <input
                    className="nodes__frame-label nodes__frame-label--edit"
                    autoFocus
                    defaultValue={f.label}
                    aria-label="Frame label"
                    onBlur={(e) => frameLabel(f.id, e.target.value.trim())}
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
                      dragNodes(e, f.nodes, 'Move frame', true)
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
          {wires.map((w) => (
            <path key={w.key} d={w.d} data-link={w.key} className={`nodes__wire nodes__wire--${w.kind}`} onDoubleClick={(e) => insertReroute(e, w.link)} />
          ))}
          {wire && byId.get(wire.from) && (
            <path d={curve(socketOut(byId.get(wire.from)!).x, socketOut(byId.get(wire.from)!).y, wire.x, wire.y)} className="nodes__wire nodes__wire--live" />
          )}
        </svg>
        <div className="nodes__layer" style={transform}>
          {level.nodes.map((n) =>
            n.type === 'reroute' ? (
              <Reroute
                key={n.id}
                node={n}
                kind={kindOf(n.id)}
                linked={linked.has(`${n.id}.in`)}
                selected={selected.includes(n.id)}
                onDown={(e) => startMove(e, n)}
                onOutput={(e) => startWire(e, n.id)}
                onInput={(e) => onInput(e, n, 'in')}
              />
            ) : (
              <NodeBox
                key={n.id}
                node={n}
                graph={evalGraph}
                groups={groups}
                ctx={ctx}
                linked={linked}
                kind={kindOf(n.id)}
                selected={selected.includes(n.id)}
                onHead={(e) => startMove(e, n)}
                onOutput={(e) => startWire(e, n.id)}
                onInput={(e, input) => onInput(e, n, input)}
                onParam={(key, v, label) => setParam(n, key, v, label)}
                onScrubStart={liveStart}
                onScrub={(key, v) => liveTo(withParam(n, key, v))}
                onScrubEnd={(key, v) => liveEnd(v === null ? null : withParam(n, key, v), 'Change node')}
                onRemove={() => removeNode(n.id)}
                onOpen={() => enterGroup(n)}
              />
            )
          )}
        </div>
        {box && (
          <div
            className="nodes__box"
            style={{
              left: Math.min(box.x0, box.x1) * view.z + view.x,
              top: Math.min(box.y0, box.y1) * view.z + view.y,
              width: Math.abs(box.x1 - box.x0) * view.z,
              height: Math.abs(box.y1 - box.y0) * view.z
            }}
          />
        )}
        <span className="nodes__zoom" aria-label="Zoom">{Math.round(view.z * 100)}%</span>
      </div>
    </section>
  )
}

function Reroute(props: {
  node: GraphNode
  kind: SocketKind
  linked: boolean
  selected: boolean
  onDown: (e: ReactPointerEvent) => void
  onOutput: (e: ReactPointerEvent) => void
  onInput: (e: ReactPointerEvent) => void
}): ReactNode {
  const { node } = props
  return (
    <div
      className={`nodes__dot nodes__dot--${props.kind}${props.selected ? ' is-selected' : ''}`}
      style={{ left: node.x, top: node.y, width: DOT, height: DOT }}
      data-node-id={node.id}
      title="Reroute: passes what it is given straight on"
      onPointerDown={props.onDown}
    >
      <span
        className={`nodes__socket nodes__socket--in nodes__socket--${props.kind}${props.linked ? ' is-linked' : ''}`}
        data-node={node.id}
        data-input="in"
        onPointerDown={props.onInput}
      />
      <span className={`nodes__socket nodes__socket--out nodes__socket--${props.kind}`} onPointerDown={props.onOutput} title="Drag to an input" />
    </div>
  )
}

function NodeBox(props: {
  node: GraphNode
  graph: NodeGraph
  groups: Map<string, NodeGroupDef>
  ctx: EvalContext
  linked: Set<string>
  kind: SocketKind
  selected: boolean
  onHead: (e: ReactPointerEvent) => void
  onOutput: (e: ReactPointerEvent) => void
  onInput: (e: ReactPointerEvent, input: string) => void
  onParam: (key: string, value: unknown, label?: string) => void
  onScrubStart: () => void
  onScrub: (key: string, value: number) => void
  onScrubEnd: (key: string, value: number | null) => void
  onRemove: () => void
  onOpen: () => void
}): ReactNode {
  const { node, graph, linked, groups } = props
  const def = nodeDef(node.type)!
  const params = shownParams(node, linked)
  const inputs: InputDef[] = nodeInputs(node, groups)
  const groupDef = node.type === 'group' ? groups.get(String(node.params?.group ?? '')) : undefined
  const title = groupDef ? groupDef.name : node.type === 'group_input' ? `Input: ${String(param<string>(node, 'name'))}` : def.label
  const size = nodeSize(node, groups, linked)
  return (
    <div
      className={`nodes__node nodes__node--${def.group.toLowerCase()}${props.selected ? ' is-selected' : ''}`}
      style={{ left: node.x, top: node.y, width: W, minHeight: size.h - PREVIEW - 14 }}
      data-node-id={node.id}
    >
      <div className="nodes__head" onPointerDown={props.onHead} title={def.note}>
        <span className="nodes__title">{title}</span>
        {def.type !== 'output' && def.type !== 'group_output' && (
          <button type="button" className="nodes__remove" aria-label={`Delete ${title}`} onClick={props.onRemove}>
            <Trash2 size={12} />
          </button>
        )}
        {def.output && <span className={`nodes__socket nodes__socket--out nodes__socket--${props.kind}`} onPointerDown={props.onOutput} title="Drag to an input" />}
      </div>
      <div className="nodes__body">
        {inputs.map((s) => (
          <div key={s.name} className="nodes__row nodes__row--input">
            <span
              className={`nodes__socket nodes__socket--in nodes__socket--${s.kind}${linked.has(`${node.id}.${s.name}`) ? ' is-linked' : ''}`}
              data-node={node.id}
              data-input={s.name}
              onPointerDown={(e) => props.onInput(e, s.name)}
            />
            <span>{s.label}</span>
          </div>
        ))}
        {params.map((p) => (
          <ParamRow key={p.key} node={node} p={p} onChange={props.onParam} onScrubStart={props.onScrubStart} onScrub={props.onScrub} onScrubEnd={props.onScrubEnd} />
        ))}
        {node.type === 'group' && (
          <div className="nodes__row">
            <button type="button" className="nodes__pick" onClick={props.onOpen} disabled={!groupDef} title="Edit the nodes inside (Tab)">
              {groupDef ? `Open group (${groupInputs(groupDef).length} in)` : 'Missing group'}
            </button>
          </div>
        )}
        <Preview node={node} graph={graph} ctx={props.ctx} />
      </div>
    </div>
  )
}

function ParamRow({ node, p, onChange, onScrubStart, onScrub, onScrubEnd }: {
  node: GraphNode
  p: ParamDef
  onChange: (key: string, value: unknown, label?: string) => void
  onScrubStart: () => void
  onScrub: (key: string, value: number) => void
  onScrubEnd: (key: string, value: number | null) => void
}): ReactNode {
  const v = param<unknown>(node, p.key)
  if (p.kind === 'select') {
    return (
      <label className="nodes__row">
        <span>{p.label}</span>
        <select value={String(v)} onChange={(e) => onChange(p.key, e.target.value)}>
          {p.options!.map((o) => (
            <option key={o.id} value={o.id}>{o.label}</option>
          ))}
        </select>
      </label>
    )
  }
  if (p.kind === 'text') {
    return (
      <label className="nodes__row">
        <span>{p.label}</span>
        <input
          key={String(v)}
          type="text"
          defaultValue={String(v)}
          onBlur={(e) => {
            const t = e.target.value.trim()
            if (t && t !== v) onChange(p.key, t, 'Rename input')
            else e.target.value = String(v)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          }}
        />
      </label>
    )
  }
  if (p.kind === 'color') {
    return (
      <label className="nodes__row">
        <span>{p.label}</span>
        <input type="color" value={String(v)} onChange={(e) => onChange(p.key, e.target.value)} />
      </label>
    )
  }
  if (p.kind === 'picture') {
    const choose = async (): Promise<void> => {
      const file = await window.sxpaint?.openFile([{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp', 'svg'] }])
      if (!file) return
      const canvas = await decodeImage(file.data, /\.svg$/i.test(file.path) ? 'image/svg+xml' : undefined)
      onChange(p.key, addPictureCanvas(canvas), 'Choose picture')
    }
    return (
      <div className="nodes__row">
        <button type="button" className="nodes__pick" onClick={() => void choose()}>
          {v ? 'Change picture' : 'Choose picture'}
        </button>
      </div>
    )
  }
  if (p.kind === 'stops') {
    const stops = v as { at: number; color: string }[]
    return (
      <div className="nodes__row nodes__row--stops">
        <span
          className="nodes__ramp"
          style={{ background: `linear-gradient(90deg, ${stops.map((s) => `${s.color} ${Math.round(s.at * 100)}%`).join(', ')})` }}
        />
        {stops.map((s, i) => (
          <input
            key={i}
            type="color"
            value={s.color}
            title={`Stop at ${Math.round(s.at * 100)}%`}
            onChange={(e) => onChange(p.key, stops.map((x, k) => (k === i ? { ...x, color: e.target.value } : x)))}
          />
        ))}
      </div>
    )
  }
  return (
    <NumberRow
      p={p}
      value={Number(v)}
      onCommit={(n) => onChange(p.key, n)}
      onScrubStart={onScrubStart}
      onScrub={(n) => onScrub(p.key, n)}
      onScrubEnd={(n) => onScrubEnd(p.key, n)}
    />
  )
}

const fmt = (v: number): string => String(Number(v.toFixed(4)))

/**
 * A number: type it (it changes the graph on Enter or when you leave the
 * field), or drag across its label to scrub it, the object following live
 * and the whole scrub one undo step.
 */
function NumberRow({ p, value, onCommit, onScrubStart, onScrub, onScrubEnd }: {
  p: ParamDef
  value: number
  onCommit: (v: number) => void
  onScrubStart: () => void
  onScrub: (v: number) => void
  onScrubEnd: (v: number | null) => void
}): ReactNode {
  const [text, setText] = useState(fmt(value))
  const editing = useRef(false)
  useEffect(() => {
    if (!editing.current) setText(fmt(value))
  }, [value])
  const done = (): void => {
    editing.current = false
    const n = Number(text)
    if (Number.isFinite(n) && n !== value) onCommit(Math.max(p.min ?? -Infinity, Math.min(p.max ?? Infinity, n)))
    else setText(fmt(value))
  }
  const scrub = (e: ReactPointerEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    const x0 = e.clientX
    const span = (p.max ?? 1) - (p.min ?? 0)
    const step = p.step ?? 0.01
    const from = value
    let next = from
    let started = false
    const move = (ev: PointerEvent): void => {
      const raw = from + ((ev.clientX - x0) / 200) * Math.min(span, 64)
      const v = Number(Math.max(p.min ?? -Infinity, Math.min(p.max ?? Infinity, Math.round(raw / step) * step)).toFixed(4))
      if (v === next) return
      if (!started) {
        started = true
        onScrubStart()
      }
      next = v
      setText(fmt(v))
      onScrub(v)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      if (started) onScrubEnd(next !== from ? next : null)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  return (
    <label className="nodes__row">
      <span className="nodes__scrub" onPointerDown={scrub}>{p.label}</span>
      <input
        type="text"
        inputMode="decimal"
        value={text}
        onFocus={() => (editing.current = true)}
        onChange={(e) => setText(e.target.value)}
        onBlur={done}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        }}
      />
    </label>
  )
}

/** What the node makes, small. The output nodes show what they get. */
function Preview({ node, graph, ctx }: { node: GraphNode; graph: NodeGraph; ctx: EvalContext }): ReactNode {
  // A picture finishing decoding redraws the previews that show it.
  const [ready, setReady] = useState(0)
  useEffect(() => onPictureReady(() => setReady((n) => n + 1)), [])
  const ref = useRef<HTMLCanvasElement>(null)
  const key = JSON.stringify(graph, (k, v) => (k === 'x' || k === 'y' || k === 'frames' ? undefined : v))
  useLayoutEffect(() => {
    const c = ref.current
    if (!c) return
    const g2 = c.getContext('2d')!
    const S = PREVIEW_PX
    let data: Float32Array, kind: 'value' | 'color'
    try {
      const ev = new GraphEval(graph, S, undefined, ctx)
      if (node.type === 'output' || node.type === 'group_output') {
        const src = graph.links.find((l) => l.to === node.id && (l.input === 'color' || l.input === 'value')) ?? graph.links.find((l) => l.to === node.id)
        if (!src) {
          g2.clearRect(0, 0, S, S)
          return
        }
        ;({ data, kind } = ev.field(src.from))
      } else {
        ;({ data, kind } = ev.field(node.id))
      }
    } catch {
      return
    }
    const img = g2.createImageData(S, S)
    for (let i = 0; i < S * S; i++) {
      const r = kind === 'color' ? data[i * 3] : data[i], gg = kind === 'color' ? data[i * 3 + 1] : data[i], b = kind === 'color' ? data[i * 3 + 2] : data[i]
      img.data[i * 4] = Math.round(Math.max(0, Math.min(1, r)) * 255)
      img.data[i * 4 + 1] = Math.round(Math.max(0, Math.min(1, gg)) * 255)
      img.data[i * 4 + 2] = Math.round(Math.max(0, Math.min(1, b)) * 255)
      img.data[i * 4 + 3] = 255
    }
    g2.putImageData(img, 0, 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, node.id, ctx, ready])
  return <canvas ref={ref} className="nodes__preview" width={PREVIEW_PX} height={PREVIEW_PX} aria-hidden="true" />
}
