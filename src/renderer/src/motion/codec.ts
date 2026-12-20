// Reads animation data from .sxp files, keeping only well-formed values.

import { newId } from '../engine/geom'
import { DEFAULT_EASE, isEase } from './easing'
import {
  CAM_DEFS, FPS_OPTIONS, MAX_DURATION, OBJ_DEFS, SCENE_DEFS, defaultDocMotion, effectDef, isEmptyMotion, parseChannel, propDef,
  type CamProp, type DocMotion, type Effect, type EffectType, type Keyframe, type LayerMotion, type MotionPath, type Tracks
} from './model'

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
  return d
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
    if ((ch.kind === 'obj' || ch.kind === 'scene') && !is3d) continue
    const d = ch.kind === 'prop' ? propDef(ch.prop) : ch.kind === 'obj' ? OBJ_DEFS[ch.prop] : ch.kind === 'scene' ? SCENE_DEFS[ch.prop] : { min: -1e6, max: 1e6 }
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
  return isEmptyMotion(m) && !m.tile ? null : m
}
