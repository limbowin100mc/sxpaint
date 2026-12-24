// Motion: the timeline controller. Owns playback, the playhead and every
// edit to keyframes, loops, motion paths and the document camera. Edits are
// recorded in the editor's history (one undo step per gesture), attributed
// to the user or the AI.
//
// Keyframes live in "track sets": one per animated layer (layer.motion.tracks,
// keyed by channel, see model.ts) plus the document camera
// (editor.motion.camera). An owner of null means the camera.

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { editor, type StageInterceptor, type ToolPointer } from '../engine/editor'
import { clamp, newId, type Point } from '../engine/geom'
import type { Layer } from '../engine/layer'
import { ui } from '../state/store'
import { whenAtRest } from '../ui/rest'
import { DEFAULT_EASE, type EaseId } from './easing'
import {
  CAM_DEFS, EFFECTS, FPS_OPTIONS, GRAPH_DEF, MAX_DURATION, OBJ_DEFS, SCENE_DEFS, SHAPE_DEF, cloneDocMotion, cloneMotion, defaultParams,
  channelAt, effectDef, emptyMotion, isEmptyMotion, setDriverHost, isPropId, newKeyframe, parseChannel, propDef, propValue, sampleTrack, trackTimes,
  type CamProp, type Channel, type ChannelDef, type DocMotion, type Effect, type EffectType, type Keyframe, type LayerMotion,
  type MotionPath, type PropId, type Tracks
} from './model'
import { pathStart, pointOnPath, smoothPathData } from './path'
import { presetById } from './presets'
import { contentBounds, pivotOf } from './render'
import { sequenceEnd } from './sequence'

// ── UI state ──────────────────────────────────────────────────────────────

export interface MotionUi {
  /** The timeline is open and the canvas shows the frame at the playhead. */
  open: boolean
  playing: boolean
  /** Playhead, seconds. */
  time: number
  /** Value changes to un-keyed properties record keyframes. */
  autoKey: boolean
  /** Timeline panel height in CSS pixels. */
  height: number
  /** Selected keyframe ids. */
  selected: string[]
  /** Layers whose tracks are folded away in the timeline, by id. */
  folded: Record<string, boolean>
  /** Bumped on every animation edit so views re-render. */
  rev: number
  /** Drawing a motion path on the canvas: who will travel along it. */
  drawingPath: { layerId: string; objectId?: string } | null
  /** The timeline shows value curves (the graph editor) instead of keyframe rows. */
  graph: boolean
  /** Channels hidden in the graph editor, by layer id and channel. */
  graphHidden: Record<string, boolean>
}

export const useMotion = create<MotionUi>()(
  persist(
    (): MotionUi => ({
      open: false,
      playing: false,
      time: 0,
      autoKey: false,
      height: 260,
      selected: [],
      folded: {},
      rev: 0,
      drawingPath: null,
      graph: false,
      graphHidden: {}
    }),
    { name: 'sxpaint-motion', version: 1, partialize: (s) => ({ autoKey: s.autoKey, height: s.height, graph: s.graph }) }
  )
)

const st = (): MotionUi => useMotion.getState()

/** Raised for invalid input from the AI bridge. */
export class MotionInputError extends Error {}

// ── Channel sources ───────────────────────────────────────────────────────
// 3D objects and layer effects live outside this module; they register how
// to read their current value, change it without keyframes, and name it.

export interface ChannelSource {
  /** The value when the channel has no keyframes; undefined if its target is gone. */
  get(layer: Layer, ch: Channel): number | undefined
  /** Changes the static value (records its own undo step). */
  set?(layer: Layer, ch: Channel, v: number): void
  /** Name and limits for the interface. */
  def?(layer: Layer, ch: Channel): Partial<ChannelDef> | null
}

const sources: Partial<Record<Channel['kind'], ChannelSource>> = {}

export function registerChannelSource(kind: 'obj' | 'scene' | 'fx' | 'shape' | 'geo', src: ChannelSource): void {
  sources[kind] = src
}

/** An animatable thing: a layer, or null for the document camera. */
export type Owner = Layer | null

/** Name, unit and limits of a channel. */
export function channelInfo(owner: Owner, key: string): ChannelDef {
  if (!owner) {
    const d = CAM_DEFS[key as CamProp] ?? CAM_DEFS.x
    return { id: key, ...d }
  }
  const ch = parseChannel(key)
  if (!ch) return { id: key, label: key, unit: '', rest: 0, min: -1e6, max: 1e6, step: 0.01, display: 1 }
  if (ch.kind === 'prop') return propDef(ch.prop)
  const extra = sources[ch.kind]?.def?.(owner, ch) ?? {}
  if (ch.kind === 'obj') return { id: key, ...OBJ_DEFS[ch.prop], ...extra }
  if (ch.kind === 'scene') return { id: key, ...SCENE_DEFS[ch.prop], ...extra }
  if (ch.kind === 'shape') return { id: key, ...SHAPE_DEF, ...extra }
  if (ch.kind === 'geo') return { id: key, ...GRAPH_DEF, ...extra }
  return { id: key, label: ch.param, unit: '', rest: 0, min: -1e6, max: 1e6, step: 0.01, display: 1, ...extra }
}

// ── Time ──────────────────────────────────────────────────────────────────

export const doc = (): DocMotion => editor.motion

/** How far the playhead goes: the animation, or the sequence when it runs longer. */
export const span = (): number => Math.max(doc().duration, sequenceEnd(doc().sequence))

export function snapTime(t: number): number {
  const fps = doc().fps
  return Math.round(t * fps) / fps
}

/** Two times on the same frame. */
const sameFrame = (a: number, b: number): boolean => Math.abs(a - b) < 0.5 / doc().fps

/** The playhead, seconds. */
export const currentTime = (): number => st().time

export function setTime(t: number, snap = false): void {
  let v = clamp(t, 0, span())
  if (snap) v = clamp(snapTime(v), 0, span())
  if (st().open) {
    editor.animTime = v
    editor.invalidate()
  }
  if (v !== st().time) useMotion.setState({ time: v })
}

let raf = 0
let last = 0

function tick(now: number): void {
  const dt = Math.min(0.25, Math.max(0, (now - last) / 1000))
  last = now
  const d = span()
  let t = st().time + dt
  if (t >= d) {
    if (doc().loop && d > 0) t %= d
    else {
      setTime(d)
      pause()
      return
    }
  }
  setTime(t)
  raf = requestAnimationFrame(tick)
}

export function play(): void {
  if (st().playing) return
  if (!st().open) openMotion()
  commit()
  if (st().time >= span() - 1e-6) setTime(0)
  useMotion.setState({ playing: true })
  last = performance.now()
  raf = requestAnimationFrame(tick)
}

export function pause(): void {
  if (raf) cancelAnimationFrame(raf)
  raf = 0
  if (st().playing) useMotion.setState({ playing: false })
}

export const togglePlay = (): void => (st().playing ? pause() : play())

export function stepFrame(dir: 1 | -1): void {
  pause()
  setTime(snapTime(st().time) + dir / doc().fps, true)
}

// ── Track sets ────────────────────────────────────────────────────────────

interface TrackSet {
  owner: Owner
  tracks: Tracks
}

function trackSets(): TrackSet[] {
  const out: TrackSet[] = []
  for (const l of editor.layers) if (l.motion) out.push({ owner: l, tracks: l.motion.tracks })
  if (doc().camera) out.push({ owner: null, tracks: doc().camera! })
  return out
}

/** Every keyframe id in the document. */
export function allKeyIds(): string[] {
  return trackSets().flatMap((s) => Object.values(s.tracks).flatMap((k) => k?.map((key) => key.id) ?? []))
}

/** Jumps to the previous or next keyframe of anything. */
export function jumpKey(dir: 1 | -1): void {
  pause()
  const times = [...new Set(trackSets().flatMap((s) => trackTimes(s.tracks)))].sort((a, b) => a - b)
  const now = st().time
  const next = dir > 0 ? times.find((t) => t > now + 1e-4) : [...times].reverse().find((t) => t < now - 1e-4)
  setTime(next ?? (dir > 0 ? doc().duration : 0))
}

// ── Opening ───────────────────────────────────────────────────────────────

/**
 * The timeline changes the stage's height. If the whole picture was in view,
 * keep it in view once the stage has resized.
 */
function keepPictureInView(): void {
  const { zoom, panX, panY } = editor.view
  const fits = panX >= -1 && panY >= -1 && panX + editor.width * zoom <= editor.stageW + 1 && panY + editor.height * zoom <= editor.stageH + 1
  if (!fits) return
  const before = editor.stageH
  const off = editor.on('view', () => {
    if (editor.stageH === before) return
    off()
    clearTimeout(timer)
    editor.fitToWindow()
  })
  const timer = window.setTimeout(off, 1000)
}

export function openMotion(): void {
  if (st().open) return
  editor.commitPending()
  keepPictureInView()
  useMotion.setState({ open: true })
  editor.animTime = clamp(st().time, 0, span())
  editor.stageInterceptor = grip
  editor.invalidate()
  editor.emit('motion')
}

export function closeMotion(): void {
  if (!st().open) return
  pause()
  commit()
  cancelPathDrawing()
  editor.commitPending()
  keepPictureInView()
  useMotion.setState({ open: false, selected: [] })
  editor.animTime = null
  editor.stageInterceptor = null
  editor.invalidate()
  editor.updateCursor()
  editor.emit('motion')
}

export const toggleMotion = (): void => (st().open ? closeMotion() : openMotion())

// ── History ───────────────────────────────────────────────────────────────

interface Snap {
  doc: DocMotion
  layers: [Layer, LayerMotion | null][]
}

function snap(): Snap {
  return { doc: cloneDocMotion(doc()), layers: editor.layers.map((l) => [l, cloneMotion(l.motion)]) }
}

function snapKey(s: Snap): string {
  return JSON.stringify([s.doc, s.layers.map(([l, m]) => [l.id, m])])
}

function restore(s: Snap): void {
  editor.motion = cloneDocMotion(s.doc)
  for (const [layer, m] of s.layers) layer.motion = cloneMotion(m)
  changed()
}

/** Re-renders the canvas and every view of the animation. */
export function changed(): void {
  const valid = new Set(allKeyIds())
  const selected = st().selected.filter((id) => valid.has(id))
  useMotion.setState((s) => ({ rev: s.rev + 1, selected }))
  if (st().time > span()) setTime(span())
  editor.invalidate()
  editor.emit('motion')
}

function record(label: string, before: Snap): void {
  const after = snap()
  const a = snapKey(before), b = snapKey(after)
  if (a === b) return
  editor.pushHistory({
    label,
    bytes: a.length + b.length,
    undo: () => restore(before),
    redo: () => restore(after)
  })
}

let session: { label: string; before: Snap; stop: () => void } | null = null

/**
 * Starts (or continues) an edit gesture such as a slider drag; it becomes one
 * undo step when `commit` is called or after a short pause.
 */
export function begin(label: string): void {
  if (session && session.label === label) {
    session.stop()
    session.stop = whenAtRest(commit, 700)
    return
  }
  commit()
  session = { label, before: snap(), stop: whenAtRest(commit, 700) }
}

export function commit(): void {
  const s = session
  if (!s) return
  session = null
  s.stop()
  record(s.label, s.before)
}

let batching = false

/** One discrete, undoable change. Inside `batch`, it joins the batch's step. */
export function edit<T>(label: string, fn: () => T): T {
  if (batching) return fn()
  commit()
  const before = snap()
  const out = fn()
  tidy()
  changed()
  record(label, before)
  return out
}

/** Several edits recorded as one undo step (an AI request, for example). */
export function batch<T>(label: string, fn: () => T): T {
  if (batching) return fn()
  return edit(label, () => {
    batching = true
    try {
      return fn()
    } finally {
      batching = false
    }
  })
}

/** Drops animation that no longer does anything, or whose target is gone. */
function tidy(): void {
  for (const l of editor.layers) {
    const m = l.motion
    if (!m) continue
    for (const [key, keys] of Object.entries(m.tracks)) {
      if (!keys || keys.length === 0) {
        delete m.tracks[key]
        continue
      }
      const ch = parseChannel(key)
      if (!ch) delete m.tracks[key]
      else if (ch.kind !== 'prop' && sources[ch.kind] && sources[ch.kind]!.get(l, ch) === undefined) delete m.tracks[key]
    }
    for (const [k, v] of Object.entries(m.base)) {
      if (!isPropId(k) || Math.abs(v - propDef(k).rest) < 1e-6) delete m.base[k]
    }
    if (m.objPaths) {
      for (const id of Object.keys(m.objPaths)) {
        if (sources.obj?.get(l, { kind: 'obj', id, prop: 'x' }) === undefined) delete m.objPaths[id]
      }
      if (Object.keys(m.objPaths).length === 0) delete m.objPaths
    }
    if (m.strips) {
      // A strip whose rig is gone plays nothing.
      m.strips = m.strips.filter((s) => !rigSource || rigSource(l, s.rig) !== null)
      if (!m.strips.length) delete m.strips
    }
    if (m.drivers) {
      for (const key of Object.keys(m.drivers)) {
        const ch = parseChannel(key)
        if (!ch || (ch.kind !== 'prop' && sources[ch.kind] && sources[ch.kind]!.get(l, ch) === undefined)) delete m.drivers[key]
      }
      if (Object.keys(m.drivers).length === 0) delete m.drivers
    }
    if (isEmptyMotion(m) && !m.tile) l.motion = null
  }
  const cam = doc().camera
  if (cam) {
    for (const [k, keys] of Object.entries(cam)) if (!keys?.length) delete cam[k]
    if (Object.keys(cam).length === 0) delete doc().camera
  }
}

// ── Reading ───────────────────────────────────────────────────────────────

export const ensure = (layer: Layer): LayerMotion => (layer.motion ??= emptyMotion())

function tracksOf(owner: Owner, create: boolean): Tracks | undefined {
  if (owner) return create ? ensure(owner).tracks : owner.motion?.tracks
  if (create) return (doc().camera ??= {})
  return doc().camera
}

/** The value a channel has without keyframes. */
function staticValue(owner: Owner, key: string): number {
  if (!owner) return CAM_DEFS[key as CamProp]?.rest ?? 0
  const ch = parseChannel(key)
  if (!ch) return 0
  if (ch.kind === 'prop') return owner.motion ? propValue(owner.motion, ch.prop, 0) : propDef(ch.prop).rest
  return sources[ch.kind]?.get(owner, ch) ?? channelInfo(owner, key).rest
}

export function valueAt(owner: Owner, key: string, t = st().time): number {
  if (owner?.motion?.drivers?.[key]) return channelAt(owner.motion, key, t, rawValueAt(owner, key, t))
  return rawValueAt(owner, key, t)
}

/** The keyed or resting value, before any driver. */
function rawValueAt(owner: Owner, key: string, t: number): number {
  const keys = tracksOf(owner, false)?.[key]
  if (keys?.length) return sampleTrack(keys, t)
  return staticValue(owner, key)
}

export function keyAt(owner: Owner, key: string, t = st().time): Keyframe | undefined {
  return tracksOf(owner, false)?.[key]?.find((k) => sameFrame(k.t, t))
}

export function isAnimated(owner: Owner, key: string): boolean {
  return (tracksOf(owner, false)?.[key]?.length ?? 0) > 0
}

export function findKey(id: string): { owner: Owner; channel: string; key: Keyframe; keys: Keyframe[] } | null {
  for (const s of trackSets()) {
    for (const [channel, keys] of Object.entries(s.tracks)) {
      const key = keys?.find((k) => k.id === id)
      if (key) return { owner: s.owner, channel, key, keys }
    }
  }
  return null
}

// ── Keyframes ─────────────────────────────────────────────────────────────

const sortKeys = (keys: Keyframe[]): Keyframe[] => keys.sort((a, b) => a.t - b.t)

function upsertKey(tracks: Tracks, key: string, t: number, v: number, ease?: EaseId): Keyframe {
  const keys = (tracks[key] ??= [])
  const hit = keys.find((k) => sameFrame(k.t, t))
  if (hit) {
    hit.v = v
    if (ease) hit.ease = ease
    return hit
  }
  // A new key in the middle of a segment keeps that segment's easing.
  const prev = [...keys].reverse().find((k) => k.t < t)
  const k = newKeyframe(newId('k'), t, v, ease ?? prev?.ease ?? DEFAULT_EASE)
  keys.push(k)
  sortKeys(keys)
  return k
}

/** Sets a channel without starting an undo step (callers wrap it). */
function applyValue(owner: Owner, key: string, value: number): void {
  const def = channelInfo(owner, key)
  const v = clamp(value, def.min, def.max)
  const t = snapTime(st().time)
  const existing = tracksOf(owner, false)?.[key]
  if (existing?.length) {
    upsertKey(tracksOf(owner, true)!, key, t, v)
    return
  }
  const ch = owner ? parseChannel(key) : null
  if (st().autoKey || !owner) {
    // Recording (the camera always records): keep where it was at the start, land on the new value here.
    const was = valueAt(owner, key, t)
    if (Math.abs(was - v) < 1e-9 && owner) return
    const tracks = tracksOf(owner, true)!
    if (t > 1e-6) upsertKey(tracks, key, 0, was)
    upsertKey(tracks, key, t, v)
  } else if (ch?.kind === 'prop') {
    ensure(owner).base[key] = v
  } else if (ch && sources[ch.kind]?.set) {
    sources[ch.kind]!.set!(owner, ch, v)
  }
}

/** Changes a channel at the playhead (keyframe if animated, else a static value). */
export function setValue(owner: Owner, key: string, value: number): void {
  begin(`Change ${channelInfo(owner, key).label.toLowerCase()}`)
  applyValue(owner, key, value)
  changed()
}

/** The diamond button: adds a keyframe at the playhead, or removes the one there. */
export function toggleKey(owner: Owner, key: string): void {
  const t = snapTime(st().time)
  const existing = keyAt(owner, key, t)
  edit(existing ? 'Remove keyframe' : 'Add keyframe', () => {
    const tracks = tracksOf(owner, true)!
    if (existing) {
      const keys = tracks[key]
      keys.splice(keys.indexOf(existing), 1)
      if (keys.length === 0 && owner && isPropId(key)) ensure(owner).base[key] = existing.v
    } else {
      upsertKey(tracks, key, t, valueAt(owner, key, t))
    }
  })
}

export interface KeyInput {
  key: string
  t: number
  v: number
  ease?: EaseId
}

/** Adds keyframes for several channels at once (AI and presets). Call inside edit or batch. */
export function addKeys(owner: Owner, keys: KeyInput[]): void {
  const tracks = tracksOf(owner, true)!
  for (const k of keys) {
    const def = channelInfo(owner, k.key)
    upsertKey(tracks, k.key, clamp(snapTime(k.t), 0, doc().duration), clamp(k.v, def.min, def.max), k.ease)
  }
}

/** Removes every channel of a layer whose key starts with `prefix` (call inside an edit). */
/** The driver expression of a channel, if it has one. */
export function driverOf(owner: Owner, key: string): string | undefined {
  return owner?.motion?.drivers?.[key]
}

/** Where a 3D layer's rigs come from: bone ids by lower-case name (three/channels.ts). */
let rigSource: ((layer: Layer, rig: string) => Record<string, string> | null) | null = null

export function registerRigSource(fn: (layer: Layer, rig: string) => Record<string, string> | null): void {
  rigSource = fn
}

export function rigBones(layer: Layer, rig: string): Record<string, string> | null {
  return rigSource ? rigSource(layer, rig) : null
}

/** Sets (or with null removes) a channel's driver expression. Check it with checkExpr first. */
export function setDriver(layer: Layer, key: string, src: string | null): void {
  edit(src ? 'Set driver' : 'Remove driver', () => {
    if (src) (ensure(layer).drivers ??= {})[key] = src
    else if (layer.motion?.drivers) delete layer.motion.drivers[key]
  })
}

export function dropChannels(layer: Layer, prefix: string): void {
  const m = layer.motion
  if (!m) return
  for (const k of Object.keys(m.tracks)) if (k.startsWith(prefix)) delete m.tracks[k]
  if (m.drivers) for (const k of Object.keys(m.drivers)) if (k.startsWith(prefix)) delete m.drivers[k]
}

export function selectKeys(ids: string[], additive = false): void {
  const cur = st().selected
  const next = additive ? [...new Set([...cur.filter((id) => !ids.includes(id)), ...ids.filter((id) => !cur.includes(id))])] : ids
  useMotion.setState({ selected: next })
}

export function deleteKeys(ids = st().selected): void {
  if (ids.length === 0) return
  edit(ids.length === 1 ? 'Delete keyframe' : 'Delete keyframes', () => {
    for (const id of ids) {
      const hit = findKey(id)
      if (!hit) continue
      hit.keys.splice(hit.keys.indexOf(hit.key), 1)
      if (hit.keys.length === 0 && hit.owner && isPropId(hit.channel)) ensure(hit.owner).base[hit.channel] = hit.key.v
    }
  })
  useMotion.setState({ selected: [] })
}

/** `live` coalesces a drag (the curve editor) into one undo step. */
export function setEase(ids: string[], ease: EaseId, live = false): void {
  const apply = (): void => {
    for (const id of ids) {
      const hit = findKey(id)
      if (hit) hit.key.ease = ease
    }
  }
  if (!live) {
    edit('Change easing', apply)
    return
  }
  begin('Change easing')
  apply()
  changed()
}

/** Keyframe drag: call `startKeyDrag`, then `dragKeys` with the offset, then `endKeyDrag`. */
let dragOrigin: Map<string, number> | null = null

export function startKeyDrag(ids: string[]): void {
  begin('Move keyframes')
  dragOrigin = new Map()
  for (const id of ids) {
    const hit = findKey(id)
    if (hit) dragOrigin.set(id, hit.key.t)
  }
}

export function dragKeys(dt: number): void {
  if (!dragOrigin || dragOrigin.size === 0) return
  // Keep the whole group inside the timeline.
  const times = [...dragOrigin.values()]
  const lo = -Math.min(...times), hi = doc().duration - Math.max(...times)
  const d = clamp(dt, lo, hi)
  for (const [id, t0] of dragOrigin) {
    const hit = findKey(id)
    if (!hit) continue
    hit.key.t = clamp(snapTime(t0 + d), 0, doc().duration)
    sortKeys(hit.keys)
  }
  changed()
}

/** Graph editor drag: keys move in time and value; `dv` gives the value change per channel. */
let valueOrigin: Map<string, number> | null = null

export function startGraphDrag(ids: string[]): void {
  startKeyDrag(ids)
  valueOrigin = new Map()
  for (const id of ids) {
    const hit = findKey(id)
    if (hit) valueOrigin.set(id, hit.key.v)
  }
}

export function dragGraph(dt: number, dv: (channel: string) => number): void {
  if (!dragOrigin || !valueOrigin) return
  for (const [id, v0] of valueOrigin) {
    const hit = findKey(id)
    if (hit) hit.key.v = v0 + dv(hit.channel)
  }
  dragKeys(dt)
}

export function endGraphDrag(): void {
  valueOrigin = null
  endKeyDrag()
}

export function endKeyDrag(): void {
  if (!dragOrigin) return
  const moved = new Set(dragOrigin.keys())
  dragOrigin = null
  // A moved keyframe replaces one it landed on.
  for (const s of trackSets()) {
    for (const keys of Object.values(s.tracks)) {
      if (!keys) continue
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i]
        if (!moved.has(k.id) && keys.some((o) => o !== k && moved.has(o.id) && sameFrame(o.t, k.t))) keys.splice(i, 1)
      }
    }
  }
  changed()
  commit()
}

// ── Loops ─────────────────────────────────────────────────────────────────

/** Painted content covering most of the canvas: a background that should tile. */
function isBackdrop(layer: Layer): boolean {
  const b = contentBounds(layer)
  return !!b && b.w >= layer.width * 0.9 && b.h >= layer.height * 0.9
}

export function addEffect(layer: Layer, type: EffectType, params: Record<string, number | string> = {}): Effect {
  const def = effectDef(type)
  if (!def) throw new MotionInputError(`Unknown loop "${type}". Use one of: ${EFFECTS.map((e) => e.type).join(', ')}.`)
  if (def.only3d && layer.kind !== '3d') throw new MotionInputError(`${def.label} only works on 3D layers.`)
  return edit(`Add ${def.label.toLowerCase()} loop`, () => {
    const m = ensure(layer)
    const effect: Effect = { id: newId('fx'), type, on: true, params: { ...defaultParams(type), ...params } }
    m.effects.push(effect)
    if ((type === 'drift' || type === 'wave') && isBackdrop(layer)) m.tile = true
    return effect
  })
}

export function updateEffect(layer: Layer, id: string, params: Record<string, number | string>): void {
  const e = layer.motion?.effects.find((x) => x.id === id)
  if (!e) return
  begin(`Change ${effectDef(e.type)?.label.toLowerCase() ?? 'loop'}`)
  Object.assign(e.params, params)
  changed()
}

export function toggleEffect(layer: Layer, id: string): void {
  const e = layer.motion?.effects.find((x) => x.id === id)
  if (!e) return
  edit(e.on ? 'Turn off loop' : 'Turn on loop', () => {
    e.on = !e.on
  })
}

export function removeEffect(layer: Layer, id: string): void {
  edit('Remove loop', () => {
    const m = layer.motion
    if (m) m.effects = m.effects.filter((e) => e.id !== id)
  })
}

export function setTile(layer: Layer, tile: boolean): void {
  edit(tile ? 'Tile edges' : 'Stop tiling edges', () => {
    ensure(layer).tile = tile
  })
}

export function clearLayer(layer: Layer): void {
  if (!layer.motion) return
  edit('Clear animation', () => {
    layer.motion = null
  })
}

// ── Paths, pivot and parallax ─────────────────────────────────────────────

/** Gives a layer (or one 3D object on it) a motion path; null removes it. */
export function setPath(layer: Layer, path: MotionPath | null, objectId?: string, label?: string): void {
  edit(label ?? (path ? 'Motion path' : 'Remove motion path'), () => {
    const m = ensure(layer)
    if (objectId) {
      if (path) (m.objPaths ??= {})[objectId] = { ...path }
      else if (m.objPaths) delete m.objPaths[objectId]
    } else if (path) m.path = { ...path }
    else delete m.path
  })
}

/** Changes some settings of an existing path as one gesture (sliders). */
export function updatePath(layer: Layer, patch: Partial<MotionPath>, objectId?: string): void {
  const m = layer.motion
  const p = objectId ? m?.objPaths?.[objectId] : m?.path
  if (!p) return
  begin('Change motion path')
  Object.assign(p, patch)
  changed()
}

export function setPivot(layer: Layer, pivot: Point | null): void {
  edit(pivot ? 'Set pivot' : 'Reset pivot', () => {
    const m = ensure(layer)
    if (pivot) m.pivot = { x: pivot.x, y: pivot.y }
    else delete m.pivot
  })
}

export function setParallax(layer: Layer, v: number, live = false): void {
  const apply = (): void => {
    const m = ensure(layer)
    if (Math.abs(v - 1) < 1e-6) delete m.parallax
    else m.parallax = clamp(v, -5, 5)
  }
  if (!live) {
    edit('Parallax', apply)
    return
  }
  begin('Parallax')
  apply()
  changed()
}

export function clearCamera(): void {
  if (!doc().camera) return
  edit('Clear camera', () => {
    delete doc().camera
  })
}

// ── Presets ───────────────────────────────────────────────────────────────

/** Writes a preset's keyframes for the layer at the playhead. Returns where it landed. */
export function applyPreset(layer: Layer, id: string, at?: number, duration?: number): { start: number; end: number } {
  const preset = presetById(id)
  if (!preset) throw new MotionInputError(`Unknown preset "${id}".`)
  const total = doc().duration
  const d = clamp(duration ?? preset.duration, 1 / doc().fps, total)
  const now = snapTime(at ?? st().time)
  let start = preset.group === 'out' ? (now >= d - 1e-6 ? now - d : total - d) : now
  start = clamp(snapTime(start), 0, Math.max(0, total - d))
  const end = start + d
  const bounds = contentBounds(layer) ?? { x: 0, y: 0, w: layer.width, h: layer.height }
  const ref = preset.group === 'out' ? start : end
  edit(preset.label, () => {
    const m = ensure(layer)
    const tracks = preset.tracks({
      bounds,
      width: layer.width,
      height: layer.height,
      value: (p) => propValue(m, p, ref),
      layer
    })
    for (const tr of tracks) {
      // Replace whatever this channel did during the preset's span.
      const key = tr.channel ?? tr.prop!
      const keys = m.tracks[key] ?? []
      m.tracks[key] = keys.filter((k) => k.t < start - 0.5 / doc().fps || k.t > end + 0.5 / doc().fps)
      for (const k of tr.keys) upsertKey(m.tracks, key, snapTime(start + k.at * d), k.v, k.ease ?? 'linear')
    }
  })
  setTime(end)
  return { start, end }
}

// ── Timeline settings ─────────────────────────────────────────────────────

export function setDoc(patch: Partial<DocMotion>, label = 'Timeline settings'): void {
  const next: DocMotion = { ...doc(), ...patch }
  next.duration = clamp(Math.round(next.duration * 100) / 100, 0.1, MAX_DURATION)
  next.fps = FPS_OPTIONS.includes(next.fps) ? next.fps : clamp(Math.round(next.fps), 1, 60)
  if (!batching) begin(label)
  editor.motion = next
  // Keyframes past the new end move to the end.
  if (patch.duration !== undefined) {
    for (const s of trackSets()) {
      for (const keys of Object.values(s.tracks)) {
        for (const k of keys ?? []) if (k.t > next.duration) k.t = next.duration
      }
    }
  }
  changed()
}

// ── Drawing motion paths on the canvas ────────────────────────────────────

let pathPoints: Point[] = []
let lastClick = { time: 0, x: 0, y: 0 }
let pathHover: Point | null = null

function onPathKey(e: KeyboardEvent): void {
  if (!st().drawingPath) return
  if (e.key === 'Enter') {
    e.preventDefault()
    e.stopPropagation()
    finishPathDrawing()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    cancelPathDrawing()
  } else if (e.key === 'Backspace' && pathPoints.length) {
    e.preventDefault()
    e.stopPropagation()
    pathPoints.pop()
    editor.invalidateOverlay()
  }
}

/** Click points on the canvas; double-click or Enter finishes, Escape cancels. */
export function startPathDrawing(layer: Layer, objectId?: string): void {
  openMotion()
  pause()
  pathPoints = []
  useMotion.setState({ drawingPath: { layerId: layer.id, objectId } })
  window.addEventListener('keydown', onPathKey, true)
  ui().toast('Click points along the route. Double-click or press Enter to finish, Esc to cancel.')
  editor.invalidateOverlay()
}

export function cancelPathDrawing(): void {
  if (!st().drawingPath) return
  window.removeEventListener('keydown', onPathKey, true)
  pathPoints = []
  pathHover = null
  useMotion.setState({ drawingPath: null })
  editor.invalidateOverlay()
}

function finishPathDrawing(): void {
  const target = st().drawingPath
  const pts = pathPoints.filter((p, i, a) => i === 0 || Math.hypot(p.x - a[i - 1].x, p.y - a[i - 1].y) > 2)
  cancelPathDrawing()
  if (!target || pts.length < 2) return
  const layer = editor.layerById(target.layerId)
  if (!layer) return
  const first = pts[0], lastPt = pts[pts.length - 1]
  const closed = pts.length > 3 && Math.hypot(first.x - lastPt.x, first.y - lastPt.y) < 14
  const d = smoothPathData(closed ? pts.slice(0, -1) : pts, closed)
  const dur = doc().duration
  setPath(layer, { d, start: 0, end: dur, ease: closed ? 'linear' : 'ease-in-out', orient: false, cycles: closed ? 1 : 0 }, target.objectId)
}

function drawPathOverlay(ctx: CanvasRenderingContext2D): void {
  const { zoom, panX, panY } = editor.view
  const layer = editor.activeLayer
  const paths: string[] = []
  if (layer?.motion?.path) paths.push(layer.motion.path.d)
  for (const p of Object.values(layer?.motion?.objPaths ?? {})) paths.push(p.d)
  ctx.save()
  ctx.translate(panX, panY)
  ctx.scale(zoom, zoom)
  ctx.lineWidth = 1.6 / zoom
  for (const d of paths) {
    const path = new Path2D(d)
    ctx.setLineDash([])
    ctx.strokeStyle = 'rgba(0,0,0,0.5)'
    ctx.lineWidth = 3 / zoom
    ctx.stroke(path)
    ctx.setLineDash([6 / zoom, 5 / zoom])
    ctx.strokeStyle = editor.theme.guide
    ctx.lineWidth = 1.6 / zoom
    ctx.stroke(path)
    const s = pathStart(d)
    const e = pointOnPath(d, 1)
    for (const [pt, fill] of [[s, '#ffffff'], [e, editor.theme.guide]] as const) {
      if (!pt) continue
      ctx.beginPath()
      ctx.arc(pt.x, pt.y, 4.5 / zoom, 0, Math.PI * 2)
      ctx.fillStyle = fill
      ctx.fill()
      ctx.setLineDash([])
      ctx.lineWidth = 1.2 / zoom
      ctx.strokeStyle = '#1a1a1a'
      ctx.stroke()
    }
  }
  if (st().drawingPath && pathPoints.length) {
    const pts = pathHover ? [...pathPoints, pathHover] : pathPoints
    const path = new Path2D(smoothPathData(pts))
    ctx.setLineDash([])
    ctx.strokeStyle = editor.theme.guide
    ctx.lineWidth = 2 / zoom
    ctx.stroke(path)
    for (const p of pathPoints) {
      ctx.beginPath()
      ctx.arc(p.x, p.y, 4 / zoom, 0, Math.PI * 2)
      ctx.fillStyle = '#ffffff'
      ctx.fill()
      ctx.lineWidth = 1.2 / zoom
      ctx.strokeStyle = '#1a1a1a'
      ctx.stroke()
    }
  }
  ctx.restore()
}

// ── On-canvas move grip ───────────────────────────────────────────────────
// A small tab under the active layer's artwork. Dragging it moves the layer
// at the playhead: a keyframe when the position is animated (or Auto-key is
// on), otherwise a static offset. It sits below the artwork so painting the
// artwork itself never grabs it. It also hosts motion-path drawing.

const GRIP_R = 9

function gripTarget(): Layer | null {
  if (!st().open || st().drawingPath) return null
  const l = editor.activeLayer
  return l && l.visible && contentBounds(l) ? l : null
}

/** The layer's posed outline and grip position, in stage pixels. */
function gripGeometry(layer: Layer): { corners: Point[]; grip: Point } | null {
  const b = contentBounds(layer)
  if (!b) return null
  const m = editor.layerMatrix(layer) ?? new DOMMatrix()
  const corners = [
    { x: b.x, y: b.y }, { x: b.x + b.w, y: b.y }, { x: b.x + b.w, y: b.y + b.h }, { x: b.x, y: b.y + b.h }
  ].map((p) => {
    const q = m.transformPoint(new DOMPoint(p.x, p.y))
    return editor.docToScreen(q.x, q.y)
  })
  const maxY = Math.max(...corners.map((c) => c.y))
  const c = pivotOf(layer)
  const q = m.transformPoint(new DOMPoint(c.x, c.y))
  const center = editor.docToScreen(q.x, q.y)
  return {
    corners,
    grip: {
      x: clamp(center.x, GRIP_R + 4, editor.stageW - GRIP_R - 4),
      y: clamp(maxY + 18, GRIP_R + 4, editor.stageH - GRIP_R - 4)
    }
  }
}

let grabbing: { layer: Layer; sx: number; sy: number; x: number; y: number } | null = null
let gripHover = false

const grip: StageInterceptor = {
  down(p: ToolPointer): boolean {
    if (st().drawingPath) {
      const d = editor.screenToDoc(p.sx, p.sy)
      const now = performance.now()
      const dbl = now - lastClick.time < 380 && Math.hypot(p.sx - lastClick.x, p.sy - lastClick.y) < 6
      lastClick = { time: now, x: p.sx, y: p.sy }
      if (dbl) {
        finishPathDrawing()
      } else {
        pathPoints.push({ x: Math.round(d.x * 10) / 10, y: Math.round(d.y * 10) / 10 })
        editor.invalidateOverlay()
      }
      return true
    }
    const layer = gripTarget()
    const g = layer && gripGeometry(layer)
    if (!layer || !g || Math.hypot(p.sx - g.grip.x, p.sy - g.grip.y) > GRIP_R + 3) return false
    pause()
    begin('Move layer')
    grabbing = { layer, sx: p.sx, sy: p.sy, x: valueAt(layer, 'x'), y: valueAt(layer, 'y') }
    return true
  },
  move(p: ToolPointer): void {
    if (!grabbing) return
    const z = editor.view.zoom
    let dx = (p.sx - grabbing.sx) / z, dy = (p.sy - grabbing.sy) / z
    if (p.shift) {
      if (Math.abs(dx) > Math.abs(dy)) dy = 0
      else dx = 0
    }
    applyValue(grabbing.layer, 'x', Math.round(grabbing.x + dx))
    applyValue(grabbing.layer, 'y', Math.round(grabbing.y + dy))
    changed()
  },
  up(): void {
    grabbing = null
    commit()
  },
  cursor(p: ToolPointer): string | null {
    if (st().drawingPath) {
      pathHover = editor.screenToDoc(p.sx, p.sy)
      editor.invalidateOverlay()
      return 'crosshair'
    }
    const layer = gripTarget()
    const g = layer && gripGeometry(layer)
    const over = !!g && Math.hypot(p.sx - g.grip.x, p.sy - g.grip.y) <= GRIP_R + 3
    if (over !== gripHover) {
      gripHover = over
      editor.invalidateOverlay()
    }
    return over ? 'move' : null
  },
  overlay(ctx: CanvasRenderingContext2D): void {
    drawPathOverlay(ctx)
    const layer = gripTarget()
    const g = layer && gripGeometry(layer)
    if (!g) return
    ctx.save()
    // Outline of the moving artwork.
    ctx.beginPath()
    g.corners.forEach((c, i) => (i ? ctx.lineTo(c.x, c.y) : ctx.moveTo(c.x, c.y)))
    ctx.closePath()
    ctx.lineWidth = 1
    ctx.setLineDash([])
    ctx.strokeStyle = 'rgba(0,0,0,0.55)'
    ctx.stroke()
    ctx.setLineDash([4, 4])
    ctx.strokeStyle = 'rgba(255,255,255,0.85)'
    ctx.stroke()
    // The grip: a round tab with a four-way arrow.
    const { x, y } = g.grip
    const active = gripHover || !!grabbing
    ctx.setLineDash([])
    ctx.beginPath()
    ctx.arc(x, y, GRIP_R, 0, Math.PI * 2)
    ctx.fillStyle = active ? '#ffffff' : 'rgba(255,255,255,0.92)'
    ctx.shadowColor = 'rgba(0,0,0,0.35)'
    ctx.shadowBlur = 6
    ctx.shadowOffsetY = 1
    ctx.fill()
    ctx.shadowColor = 'transparent'
    ctx.lineWidth = active ? 2 : 1
    ctx.strokeStyle = '#1a1a1a'
    ctx.stroke()
    ctx.beginPath()
    const a = 4.5
    ctx.moveTo(x - a, y); ctx.lineTo(x + a, y)
    ctx.moveTo(x, y - a); ctx.lineTo(x, y + a)
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      ctx.moveTo(x + dx * a - dy * 1.8 - dx * 1.8, y + dy * a - dx * 1.8 - dy * 1.8)
      ctx.lineTo(x + dx * a, y + dy * a)
      ctx.lineTo(x + dx * a + dy * 1.8 - dx * 1.8, y + dy * a + dx * 1.8 - dy * 1.8)
    }
    ctx.lineWidth = 1.3
    ctx.stroke()
    ctx.restore()
  }
}

// ── Wiring ────────────────────────────────────────────────────────────────

let installed = false

/** Keeps the timeline in step with the document. Call once at startup. */
export function installMotion(): void {
  if (installed) return
  installed = true
  editor.beforeHistoryMove = commit
  setDriverHost({
    doc: () => editor.motion,
    rest: (m, key) => {
      const ch = parseChannel(key)
      const l = editor.layers.find((x) => x.motion === m)
      if (!ch || !l || ch.kind === 'prop') return undefined
      return sources[ch.kind]?.get(l, ch)
    },
    bones: (m, rig) => {
      const l = editor.layers.find((x) => x.motion === m)
      return l && rigSource ? rigSource(l, rig) : null
    }
  })
  editor.on('motion', () => {
    // A new or reopened document: keep the playhead inside its timeline and
    // the canvas showing the playhead's moment.
    const t = clamp(st().time, 0, doc().duration)
    if (t !== st().time) useMotion.setState({ time: t })
    if (st().open && editor.animTime !== t) {
      editor.animTime = t
      editor.invalidate()
    }
  })
}

export type { PropId }
