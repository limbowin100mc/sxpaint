// Reads animation data from .sxp files, keeping only well-formed values.

import { newId } from '../engine/geom'
import { DEFAULT_EASE, isEase } from './easing'
import { checkExpr } from './expr'
import {
  CAM_DEFS, FPS_OPTIONS, GRAPH_DEF, is3dChannel, MAX_DURATION, OBJ_DEFS, SCENE_DEFS, SHAPE_DEF, actionChannel, defaultDocMotion, effectDef, isEmptyMotion, parseChannel, propDef,
  type ActionData, type CamProp, type DocAudio, type DocMotion, type Effect, type EffectType, type Keyframe, type LayerMotion, type MotionPath, type StripData, type Tracks
} from './model'
import { readSequence } from './sequence'

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n))

function readKeys(raw: unknown, lo: number, hi: number): Keyframe[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((k): k is Keyframe => !!k && isNum(k.t) && isNum(k.v))
    .map((k) => ({ id: newId('k'), t: clamp(k.t, 0, MAX_DURATION), v: clamp(k.v, lo, hi), ease: isEase(k.ease) ? k.ease : DEFAULT_EASE }))
    .sort((a, b) => a.t - b.t)
}

function readCamera(raw: unknown): Tracks | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Tracks = {}
  for (const [k, keys] of Object.entries(raw as Record<string, unknown>)) {
    const d = CAM_DEFS[k as CamProp]
    if (!d) continue
    const good = readKeys(keys, d.min, d.max)
    if (good.length) out[k] = good
  }
  return Object.keys(out).length ? out : undefined
}

export function readDocMotion(raw: unknown): DocMotion {
  const d = defaultDocMotion()
  const r = (raw ?? {}) as Partial<DocMotion>
  if (isNum(r.duration)) d.duration = clamp(r.duration, 0.1, MAX_DURATION)
  if (isNum(r.fps)) d.fps = FPS_OPTIONS.includes(r.fps) ? r.fps : clamp(Math.round(r.fps), 1, 60)
  if (typeof r.loop === 'boolean') d.loop = r.loop
  const cam = readCamera(r.camera)
  if (cam) d.camera = cam
  const audio = readAudio(r.audio)
  if (audio) d.audio = audio
  if (Array.isArray(r.actions)) {
    const seen = new Set<string>()
    const actions: ActionData[] = []
    for (const a of r.actions as Partial<ActionData>[]) {
      if (!a || typeof a.id !== 'string' || seen.has(a.id) || typeof a.name !== 'string') continue
      const channels: Tracks = {}
      for (const [key, keys] of Object.entries((a.channels ?? {}) as Record<string, unknown>)) {
        const ch = actionChannel(key)
        if (!ch) continue
        const good = readKeys(keys, OBJ_DEFS[ch.prop].min, OBJ_DEFS[ch.prop].max)
        if (good.length) channels[key] = good
      }
      seen.add(a.id)
      actions.push({ id: a.id, name: a.name.slice(0, 80), kind: a.kind === 'pose' ? 'pose' : 'action', length: isNum(a.length) ? clamp(a.length, 0, MAX_DURATION) : 0, channels })
    }
    if (actions.length) d.actions = actions.slice(0, 500)
  }
  const seq = readSequence(r.sequence)
  if (seq) d.sequence = seq
  return d
}

/** A saved soundtrack, if its fields hang together. */
function readAudio(raw: unknown): DocAudio | undefined {
  const a = raw as Partial<DocAudio> | null
  if (!a || typeof a.asset !== 'string' || !a.asset) return undefined
  const beats = Array.isArray(a.beats) ? a.beats.filter(isNum).map((b) => clamp(b, -MAX_DURATION, MAX_DURATION * 4)).sort((x, y) => x - y).slice(0, 20000) : undefined
  const peaks = Array.isArray(a.peaks) ? a.peaks.filter(isNum).map((p) => clamp(p, 0, 1)).slice(0, 8000) : undefined
  return {
    asset: a.asset,
    name: typeof a.name === 'string' ? a.name.slice(0, 120) : 'Sound',
    offset: isNum(a.offset) ? clamp(a.offset, -MAX_DURATION * 4, MAX_DURATION) : 0,
    gain: isNum(a.gain) ? clamp(a.gain, 0, 2) : 1,
    length: isNum(a.length) ? clamp(a.length, 0, 3600) : 0,
    ...(beats?.length ? { beats } : {}),
    ...(isNum(a.bpm) ? { bpm: clamp(a.bpm, 20, 400) } : {}),
    ...(isNum(a.beatsPerBar) ? { beatsPerBar: clamp(Math.round(a.beatsPerBar), 1, 16) } : {}),
    ...(peaks?.length ? { peaks } : {})
  }
}

function readPath(raw: unknown): MotionPath | undefined {
  const p = raw as Partial<MotionPath> | null
  if (!p || typeof p.d !== 'string' || !p.d.trim()) return undefined
  return {
    d: p.d,
    start: isNum(p.start) ? clamp(p.start, 0, MAX_DURATION) : 0,
    end: isNum(p.end) ? clamp(p.end, 0, MAX_DURATION) : 1,
    ease: isEase(p.ease) ? p.ease : DEFAULT_EASE,
    orient: p.orient === true,
    cycles: isNum(p.cycles) ? clamp(Math.round(p.cycles), 0, 24) : 0
  }
}

export function readLayerMotion(raw: unknown, is3d: boolean): LayerMotion | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<LayerMotion>
  const m: LayerMotion = { tracks: {}, base: {}, effects: [], tile: r.tile === true }
  for (const [key, keys] of Object.entries((r.tracks ?? {}) as Record<string, unknown>)) {
    const ch = parseChannel(key)
    if (!ch) continue
    if (is3dChannel(ch) && !is3d) continue
    const d = ch.kind === 'prop' ? propDef(ch.prop) : ch.kind === 'obj' ? OBJ_DEFS[ch.prop] : ch.kind === 'scene' ? SCENE_DEFS[ch.prop] : ch.kind === 'shape' ? SHAPE_DEF : ch.kind === 'geo' ? GRAPH_DEF : { min: -1e6, max: 1e6 }
    const good = readKeys(keys, d.min, d.max)
    if (good.length) m.tracks[key] = good
  }
  for (const [key, v] of Object.entries((r.base ?? {}) as Record<string, unknown>)) {
    const ch = parseChannel(key)
    if (ch?.kind === 'prop' && isNum(v)) m.base[key] = clamp(v, propDef(ch.prop).min, propDef(ch.prop).max)
  }
  if (Array.isArray(r.effects)) {
    for (const e of r.effects as Partial<Effect>[]) {
      const def = e && effectDef(e.type as EffectType)
      if (!def || (def.only3d && !is3d)) continue
      const params: Record<string, number | string> = {}
      for (const p of def.params) {
        const v = e.params?.[p.key]
        if (p.options) params[p.key] = p.options.some((o) => o.value === v) ? (v as string) : p.def
        else params[p.key] = isNum(v) ? clamp(v, p.min, p.max) : p.def
      }
      m.effects.push({ id: newId('fx'), type: def.type, on: e.on !== false, params })
    }
  }
  const path = readPath(r.path)
  if (path) m.path = path
  if (is3d && r.objPaths && typeof r.objPaths === 'object') {
    for (const [id, p] of Object.entries(r.objPaths)) {
      const good = readPath(p)
      if (good) (m.objPaths ??= {})[id] = good
    }
  }
  if (r.pivot && isNum(r.pivot.x) && isNum(r.pivot.y)) m.pivot = { x: r.pivot.x, y: r.pivot.y }
  if (isNum(r.parallax) && r.parallax !== 1) m.parallax = clamp(r.parallax, -5, 5)
  if (r.drivers && typeof r.drivers === 'object') {
    for (const [key, src] of Object.entries(r.drivers as Record<string, unknown>)) {
      const ch = parseChannel(key)
      if (!ch || typeof src !== 'string' || src.length > 2000 || checkExpr(src)) continue
      if (is3dChannel(ch) && !is3d) continue
      ;(m.drivers ??= {})[key] = src
    }
  }
  if (is3d && Array.isArray(r.strips)) {
    const n = (v: unknown, lo: number, hi: number): number | undefined => (isNum(v) ? clamp(v, lo, hi) : undefined)
    const strips: StripData[] = []
    for (const s of r.strips as Partial<StripData>[]) {
      if (!s || typeof s.action !== 'string' || typeof s.rig !== 'string' || !isNum(s.start)) continue
      const opt = {
        repeat: n(s.repeat, 0.01, 1000), speed: n(s.speed, 0.01, 100), influence: n(s.influence, 0, 1),
        blendIn: n(s.blendIn, 0, MAX_DURATION), blendOut: n(s.blendOut, 0, MAX_DURATION), hold: n(s.hold, 0, MAX_DURATION)
      }
      strips.push({
        id: typeof s.id === 'string' ? s.id : newId('strip'),
        action: s.action,
        rig: s.rig,
        start: clamp(s.start, -MAX_DURATION, MAX_DURATION),
        ...Object.fromEntries(Object.entries(opt).filter(([, v]) => v !== undefined)),
        ...(s.mode === 'add' ? { mode: 'add' as const } : {}),
        ...(s.muted === true ? { muted: true } : {})
      })
    }
    if (strips.length) m.strips = strips.slice(0, 500)
  }
  return isEmptyMotion(m) && !m.tile ? null : m
}
