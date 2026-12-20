// Editing a layer's look: live effects, clipping, track mattes and
// generators. Every change is one undo step (slider drags coalesce), and
// effect settings register as keyframable Motion channels.

import { parseColor, toHex } from '../engine/color'
import { editor } from '../engine/editor'
import { ctx2d, newId } from '../engine/geom'
import { cloneFx, cloneGenerator, type Layer, type LayerFx, type LayerGenerator, type MatteMode } from '../engine/layer'
import { cloneMotion, fxKey, isEmptyMotion, type LayerMotion } from '../motion/model'
import * as M from '../motion/motion'
import { FX_DEFS, defaultFxParams, fxDef, lookById, type FxParam } from './defs'
import { GEN_DEFS, defaultGenParams, drawGenerator, genDef } from './generators'

/** Raised for invalid input (shown to the AI or the user as is). */
export class FxInputError extends Error {}

const fail = (msg: string): never => {
  throw new FxInputError(msg)
}

// ── Undo ──────────────────────────────────────────────────────────────────

interface LookSnap {
  fx: LayerFx[]
  clip: boolean
  matte: Layer['matte']
  generator: LayerGenerator | null
  motion: LayerMotion | null
}

function snapLook(l: Layer): LookSnap {
  return { fx: cloneFx(l.fx), clip: l.clip, matte: l.matte ? { ...l.matte } : null, generator: cloneGenerator(l.generator), motion: cloneMotion(l.motion) }
}

/** Redraws the layer's stored pixels from its generator (thumbnails, Make 2D). */
export function renderGeneratorCanvas(l: Layer, t = 0): void {
  if (!l.generator) return
  drawGenerator(l.generator, ctx2d(l.canvas), l.width, l.height, t, editor.motion.duration)
  l.touch()
}

function refresh(l: Layer): void {
  if (l.generator) renderGeneratorCanvas(l)
  editor.invalidate()
  editor.emit('layers')
  M.changed()
}

function restoreLook(l: Layer, s: LookSnap): void {
  l.fx = cloneFx(s.fx)
  l.clip = s.clip
  l.matte = s.matte ? { ...s.matte } : null
  l.generator = cloneGenerator(s.generator)
  l.motion = cloneMotion(s.motion)
  refresh(l)
}

function push(l: Layer, label: string, before: LookSnap): void {
  const after = snapLook(l)
  const a = JSON.stringify(before), b = JSON.stringify(after)
  if (a === b) return
  editor.pushHistory({
    label,
    bytes: a.length + b.length,
    undo: () => restoreLook(l, before),
    redo: () => restoreLook(l, after)
  })
}

let session: { layer: Layer; label: string; before: LookSnap; timer: number } | null = null

export function commitLook(): void {
  const s = session
  if (!s) return
  session = null
  clearTimeout(s.timer)
  push(s.layer, s.label, s.before)
}

/** One undoable change to a layer's look. */
export function lookEdit<T>(l: Layer, label: string, fn: () => T): T {
  commitLook()
  M.commit()
  const before = snapLook(l)
  const out = fn()
  // Removing effects can leave keyframe-free animation behind.
  if (l.motion && isEmptyMotion(l.motion) && !l.motion.tile) l.motion = null
  refresh(l)
  push(l, label, before)
  return out
}

/** A gesture (slider drag): changes coalesce into one step after a short pause. */
function lookLive(l: Layer, label: string, fn: () => void): void {
  if (!session || session.layer !== l || session.label !== label) {
    commitLook()
    M.commit()
    session = { layer: l, label, before: snapLook(l), timer: 0 }
  }
  clearTimeout(session.timer)
  session.timer = window.setTimeout(commitLook, 600)
  fn()
  refresh(l)
}

// ── Parameters ────────────────────────────────────────────────────────────

/** Checks and normalizes settings against their definitions. Returns the clean values and any unknown keys. */
export function coerceParams(defs: FxParam[], given: Record<string, unknown>, where: string): { params: Record<string, number | string>; unknown: string[] } {
  const params: Record<string, number | string> = {}
  const unknown: string[] = []
  for (const [key, raw] of Object.entries(given)) {
    if (raw === undefined || key === 'type' || key === 'id' || key === 'on') continue
    const d = defs.find((p) => p.key === key)
    if (!d) {
      unknown.push(key)
      continue
    }
    switch (d.kind) {
      case 'number': {
        const n = Number(raw)
        if (!Number.isFinite(n)) fail(`${where}.${key} must be a number.`)
        params[key] = Math.min(d.max ?? Infinity, Math.max(d.min ?? -Infinity, n))
        break
      }
      case 'toggle':
        params[key] = raw === true || raw === 1 || raw === '1' || raw === 'true' ? 1 : 0
        break
      case 'color': {
        const s = String(raw).trim()
        if (s === '' || s === 'none') {
          params[key] = ''
          break
        }
        const c = parseColor(s)
        if (!c) fail(`${where}.${key}: "${s}" is not a color.`)
        params[key] = toHex(c!, true)
        break
      }
      case 'option': {
        const s = String(raw)
        if (d.options && !d.options.some((o) => o.value === s)) fail(`${where}.${key} must be one of: ${d.options.map((o) => o.value).join(', ')}.`)
        params[key] = s
        break
      }
      default:
        params[key] = String(raw)
    }
  }
  return { params, unknown }
}

// ── Effects ───────────────────────────────────────────────────────────────

function findFx(l: Layer, id: string): LayerFx {
  const f = l.fx.find((x) => x.id === id || x.type === id)
  if (!f) fail(`Layer "${l.name}" has no effect "${id}". Its effects: ${l.fx.map((x) => `${x.id} (${x.type})`).join(', ') || 'none'}.`)
  return f!
}

function makeFx(type: string, given: Record<string, unknown>, where: string): { fx: LayerFx; unknown: string[] } {
  const def = fxDef(type)
  if (!def) fail(`${where}: unknown effect "${type}". Use one of: ${FX_DEFS.map((d) => d.type).join(', ')}.`)
  const { params, unknown } = coerceParams(def!.params, given, where)
  return { fx: { id: newId('lfx'), type, on: given.on !== false, params: { ...defaultFxParams(type), ...params } }, unknown }
}

export function addFx(l: Layer, type: string, params: Record<string, unknown> = {}): LayerFx {
  const { fx } = makeFx(type, params, 'effect')
  return lookEdit(l, `Add ${fxDef(type)!.label.toLowerCase()}`, () => {
    l.fx.push(fx)
    return fx
  })
}

/** Changes settings; `live` coalesces a slider drag. */
export function updateFx(l: Layer, id: string, params: Record<string, unknown>, live = false): void {
  const f = findFx(l, id)
  const { params: clean } = coerceParams(fxDef(f.type)!.params, params, f.type)
  const apply = (): void => {
    Object.assign(f.params, clean)
  }
  if (live) lookLive(l, `Change ${fxDef(f.type)!.label.toLowerCase()}`, apply)
  else lookEdit(l, `Change ${fxDef(f.type)!.label.toLowerCase()}`, apply)
}

export function toggleFx(l: Layer, id: string): void {
  const f = findFx(l, id)
  lookEdit(l, f.on ? 'Turn effect off' : 'Turn effect on', () => {
    f.on = !f.on
  })
}

export function removeFx(l: Layer, id: string): void {
  const f = findFx(l, id)
  lookEdit(l, `Remove ${fxDef(f.type)?.label.toLowerCase() ?? 'effect'}`, () => {
    l.fx = l.fx.filter((x) => x !== f)
    M.dropChannels(l, `fx:${f.id}:`)
  })
}

export function moveFx(l: Layer, id: string, dir: -1 | 1): void {
  const i = l.fx.findIndex((x) => x.id === id)
  const j = i + dir
  if (i < 0 || j < 0 || j >= l.fx.length) return
  lookEdit(l, 'Reorder effects', () => {
    const [f] = l.fx.splice(i, 1)
    l.fx.splice(j, 0, f)
  })
}

export function clearFx(l: Layer): void {
  if (!l.fx.length) return
  lookEdit(l, 'Clear effects', () => {
    for (const f of l.fx) M.dropChannels(l, `fx:${f.id}:`)
    l.fx = []
  })
}

/** Adds a ready-made stack of effects. */
export function applyLook(l: Layer, id: string, replace = false): LayerFx[] {
  const look = lookById(id)
  if (!look) fail(`Unknown look "${id}".`)
  const made = look!.effects.map((e, i) => makeFx(e.type, e.params ?? {}, `look.effects[${i}]`).fx)
  return lookEdit(l, `${look!.label} look`, () => {
    if (replace) {
      for (const f of l.fx) M.dropChannels(l, `fx:${f.id}:`)
      l.fx = []
    }
    l.fx.push(...made)
    return made
  })
}

// ── Clipping and mattes ───────────────────────────────────────────────────

export function setClip(l: Layer, clip: boolean): void {
  lookEdit(l, clip ? 'Clip to layer below' : 'Release clipping mask', () => {
    l.clip = clip
  })
}

export const MATTE_MODES: MatteMode[] = ['alpha', 'alpha-inverted', 'luma', 'luma-inverted']

export function setMatte(l: Layer, matteLayer: Layer | null, mode: MatteMode = 'alpha'): void {
  if (matteLayer === l) fail('A layer can\'t be its own matte.')
  if (matteLayer?.matte?.layer === l.id) fail(`"${matteLayer.name}" already uses "${l.name}" as its matte.`)
  lookEdit(l, matteLayer ? `Matte: ${matteLayer.name}` : 'Remove matte', () => {
    l.matte = matteLayer ? { layer: matteLayer.id, mode } : null
  })
}

// ── Generators ────────────────────────────────────────────────────────────

export function makeGenerator(type: string, given: Record<string, unknown> = {}): { gen: LayerGenerator; unknown: string[] } {
  const def = genDef(type)
  if (!def) fail(`Unknown generator "${type}". Use one of: ${GEN_DEFS.map((d) => d.type).join(', ')}.`)
  const style = typeof given.style === 'string' ? given.style : undefined
  const { params, unknown } = coerceParams(def!.params, given, type)
  return { gen: { type, params: { ...defaultGenParams(type, style), ...params } }, unknown }
}

/** Adds a new layer above the active one that draws itself (one undo step). */
export function addGeneratorLayer(type: string, params: Record<string, unknown> = {}, name?: string): Layer {
  const { gen } = makeGenerator(type, params)
  const label = name?.trim() || genDef(type)!.label
  return editor.addLayer({
    name: label,
    init: (layer) => {
      layer.generator = gen
      renderGeneratorCanvas(layer)
    }
  })
}

export function updateGenerator(l: Layer, params: Record<string, unknown>, live = false): void {
  if (!l.generator) fail(`Layer "${l.name}" is not a generator layer.`)
  const gen = l.generator!
  const def = genDef(gen.type)!
  // A new particle style brings that style's look unless other settings are given with it.
  const styleChange = gen.type === 'particles' && typeof params.style === 'string' && params.style !== gen.params.style
  const { params: clean } = coerceParams(def.params, params, gen.type)
  const apply = (): void => {
    if (styleChange) Object.assign(gen.params, defaultGenParams('particles', String(params.style)))
    Object.assign(gen.params, clean)
  }
  if (live) lookLive(l, `Change ${def.label.toLowerCase()}`, apply)
  else lookEdit(l, `Change ${def.label.toLowerCase()}`, apply)
}

/** Keeps the generator's current frame as ordinary pixels. */
export function bakeGenerator(l: Layer): void {
  if (!l.generator) return
  const t = M.useMotion.getState().open ? M.useMotion.getState().time : 0
  editor.structural('Make 2D', () => {
    const c = l.canvas
    const copy = document.createElement('canvas')
    copy.width = c.width
    copy.height = c.height
    drawGenerator(l.generator!, ctx2d(copy), c.width, c.height, t, editor.motion.duration)
    l.replaceCanvas(copy)
  })
  lookEdit(l, 'Make 2D', () => {
    l.generator = null
  })
}

// ── Motion channels for effect settings ───────────────────────────────────

let installed = false

export function installFxChannels(): void {
  if (installed) return
  installed = true
  M.registerChannelSource('fx', {
    get(layer, ch) {
      if (ch.kind !== 'fx') return undefined
      const f = layer.fx.find((x) => x.id === ch.id)
      if (!f) return undefined
      const v = Number(f.params[ch.param] ?? fxDef(f.type)?.params.find((p) => p.key === ch.param)?.def)
      return Number.isFinite(v) ? v : 0
    },
    set(layer, ch, v) {
      if (ch.kind === 'fx') updateFx(layer, ch.id, { [ch.param]: v })
    },
    def(layer, ch) {
      if (ch.kind !== 'fx') return null
      const f = layer.fx.find((x) => x.id === ch.id)
      const d = f && fxDef(f.type)
      const p = d?.params.find((x) => x.key === ch.param)
      if (!d || !p) return null
      return { label: `${d.label} · ${p.label}`, unit: p.unit ?? '', min: p.min ?? -1e6, max: p.max ?? 1e6, step: p.step ?? 0.01, display: 1, rest: Number(p.def) || 0 }
    }
  })
}

/** The keyframable (numeric) settings of an effect. */
export function numericParams(type: string): FxParam[] {
  return (fxDef(type)?.params ?? []).filter((p) => p.kind === 'number')
}

export { fxKey }
