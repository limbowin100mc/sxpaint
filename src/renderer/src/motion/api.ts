// Animation commands for the AI bridge (MCP tools animate_layer,
// animate_camera, set_timeline, export_animation, export_frames). Inputs are
// validated here; problems are raised as MotionInputError with a message the
// AI can act on.

import type { ANIM_LOOPS, ANIM_PROPERTIES } from '@shared/protocol'
import { editor } from '../engine/editor'
import { createCanvas, ctx2d } from '../engine/geom'
import type { Layer } from '../engine/layer'
import { fxDef } from '../fx/defs'
import { renderFrame } from '../fx/compose'
import { EASES, isEase, type EaseId } from './easing'
import { checkExpr } from './expr'
import { exportAnimation, formatSupported, frameTimes, lastExportHadSound, type AnimFormat } from './export'
import { beatAt } from './audio'
import { mixPlan } from './sequence'
import { exportLength, sequenceOn } from './sequence-play'
import {
  CAM_DEFS, CAM_PROPS, EFFECTS, FPS_OPTIONS, MAX_DURATION, OBJ_DEFS, OBJ_PROPS, PROPS, PROP_IDS, SCENE_DEFS, SCENE_PROPS,
  effectDef, fxKey, isPropId, objKey, parseChannel, sceneKey, shapeKey, type EffectType, type MotionPath, type ObjProp, type PropId,
  type SceneProp
} from './model'
import * as M from './motion'
import { graphChannels } from '../three/channels'
import type { ObjectData } from '../three/types'
import { checkCancelled, type JobContext } from '../engine/jobs'
import { isValidPath, smoothPathData } from './path'
import { PRESETS } from './presets'

// The MCP schemas list these names too; fail the build if the lists drift.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const propsInSync: Same<(typeof ANIM_PROPERTIES)[number], PropId> = true
const loopsInSync: Same<(typeof ANIM_LOOPS)[number], EffectType> = true
void propsInSync
void loopsInSync

const fail = (msg: string): never => {
  throw new M.MotionInputError(msg)
}

type Params = Record<string, unknown>

function ease(v: unknown, field: string): EaseId | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const s = String(v).trim().replace(/^cubic-bezier\(/, 'bezier(')
  if (isEase(s)) return s
  return fail(`${field}: unknown easing "${String(v)}". Use one of ${EASES.map((e) => e.id).join(', ')}, or "cubic-bezier(x1, y1, x2, y2)".`)
}

function num(v: unknown, field: string): number {
  const n = Number(v)
  if (v === undefined || v === null || !Number.isFinite(n)) fail(`${field} must be a number.`)
  return n
}

const r3 = (n: number): number => +n.toFixed(3)

/** Describes a layer's animation for the AI. */
export function describeLayer(l: Layer): Record<string, unknown> | null {
  const m = l.motion
  if (!m) return null
  const keyframes: Record<string, unknown> = {}
  for (const [k, keys] of Object.entries(m.tracks)) {
    if (keys?.length) keyframes[k] = keys.map((key) => ({ time: r3(key.t), value: +key.v.toFixed(4), easing: key.ease }))
  }
  const statics = Object.fromEntries(Object.entries(m.base).map(([k, v]) => [k, +v.toFixed(4)]))
  return {
    layer: l.name,
    layer_id: l.id,
    keyframes,
    ...(Object.keys(statics).length ? { static_values: statics } : {}),
    loops: m.effects.map((e) => ({ type: e.type, on: e.on, ...e.params })),
    tile: m.tile,
    ...(m.path ? { path: m.path } : {}),
    ...(m.objPaths ? { object_paths: m.objPaths } : {}),
    ...(m.pivot ? { pivot: m.pivot } : {}),
    ...(m.parallax !== undefined ? { parallax: m.parallax } : {}),
    ...(m.drivers && Object.keys(m.drivers).length ? { drivers: m.drivers } : {})
  }
}

function cameraInfo(): Record<string, unknown> | null {
  const c = editor.motion.camera
  if (!c) return null
  return Object.fromEntries(Object.entries(c).map(([k, keys]) => [k, keys.map((key) => ({ time: r3(key.t), value: +key.v.toFixed(4), easing: key.ease }))]))
}

export function timelineInfo(): Record<string, unknown> {
  const { duration, fps, loop } = editor.motion
  const st = M.useMotion.getState()
  const camera = cameraInfo()
  return {
    duration,
    fps,
    loop,
    timeline_open: st.open,
    playing: st.playing,
    playhead: r3(st.time),
    ...(camera ? { camera } : {}),
    animated_layers: editor.layers.map(describeLayer).filter(Boolean)
  }
}

/** Static reference for get_canvas_info. */
export function animationVocabulary(): Record<string, unknown> {
  return {
    properties: PROPS.map((p) => ({
      name: p.id,
      rest: p.rest,
      unit: p.id === 'opacity' ? '0 to 1' : p.unit === '%' ? 'multiplier (1 = unchanged)' : p.unit
    })),
    object_properties: OBJ_PROPS.map((p) => ({ name: p, unit: OBJ_DEFS[p].unit === '%' ? 'multiplier' : OBJ_DEFS[p].unit })),
    scene_properties: SCENE_PROPS.map((p) => ({ name: p, rest: SCENE_DEFS[p].rest, unit: SCENE_DEFS[p].unit === '%' ? 'multiplier' : SCENE_DEFS[p].unit })),
    camera_properties: CAM_PROPS.map((p) => ({ name: p, rest: CAM_DEFS[p].rest, unit: CAM_DEFS[p].unit === '%' ? 'multiplier' : CAM_DEFS[p].unit })),
    loops: EFFECTS.map((e) => ({
      type: e.type,
      description: e.hint,
      ...(e.only3d ? { only_3d_layers: true } : {}),
      params: e.params.map((p) => (p.options ? { name: p.key, options: p.options.map((o) => o.value), default: p.def } : { name: p.key, min: p.min, max: p.max, default: p.def }))
    })),
    presets: PRESETS.map((p) => ({ name: p.id, group: p.group, duration: p.duration })),
    easings: EASES.map((e) => e.id)
  }
}

interface KeyInput {
  shape_key?: unknown
  input?: unknown
  step?: unknown
  property?: unknown
  time?: unknown
  beat?: unknown
  value?: unknown
  easing?: unknown
  object?: unknown
  effect?: unknown
}

/**
 * A keyframe's time: seconds, or `beat` (from 0, fractional) on the
 * soundtrack's beats, which is how motion is cut to the music.
 */
function keyTime(k: { time?: unknown; beat?: unknown }, where: string): number {
  let t: number
  if (k.beat !== undefined) {
    if (k.time !== undefined) fail(`${where}: give time or beat, not both.`)
    const b = num(k.beat, `${where}.beat`)
    const at = beatAt(b)
    if (at === null) fail(`${where}.beat needs a soundtrack with beats (soundtrack { path }).`)
    t = Math.round(at! * 1000) / 1000
  } else t = num(k.time, `${where}.time`)
  if (t < 0 || t > MAX_DURATION) fail(`${where}.time must be between 0 and ${MAX_DURATION} seconds${k.beat !== undefined ? ` (beat ${String(k.beat)} falls at ${t} s)` : ''}.`)
  return t
}

interface LoopInput {
  type?: unknown
  [k: string]: unknown
}

interface PresetInput {
  name?: unknown
  time?: unknown
  beat?: unknown
  duration?: unknown
}

interface PathInput {
  d?: unknown
  points?: unknown
  closed?: unknown
  start?: unknown
  end?: unknown
  easing?: unknown
  orient?: unknown
  cycles?: unknown
  object?: unknown
}

const OBJ_ALIASES: Record<string, ObjProp> = { rotation: 'rotation_z', depth: 'z', spin: 'rotation_z', turn: 'rotation_y', tilt: 'rotation_x' }

/** Turns one keyframe input into a channel key on this layer. */
function channelFor(layer: Layer, k: KeyInput, i: number, list = 'keyframes'): string {
  const where = `${list}[${i}]`
  const prop = String(k.property ?? '')
  if (k.shape_key !== undefined && k.shape_key !== null && k.shape_key !== '') {
    const obj = String(k.object ?? '')
    if (!obj) fail(`${where}: shape_key needs "object", the model it belongs to.`)
    const s = layer.scene as unknown as { getObject?: (id: string) => { name: string; shapeKeys?: { id: string; name: string }[] } | undefined } | null
    const o = s?.getObject?.(obj)
    if (!o) fail(`${where}: there is no 3D object "${obj}" on layer "${layer.name}".`)
    const ref = String(k.shape_key)
    const key = o!.shapeKeys?.find((x) => x.id === ref) ?? o!.shapeKeys?.find((x) => x.name.toLowerCase() === ref.toLowerCase())
    if (!key) fail(`${where}: "${o!.name}" has no shape key "${ref}" (${o!.shapeKeys?.map((x) => x.name).join(', ') || 'none: make one with sculpt_3d shape_key'}).`)
    return shapeKey(obj, key!.id)
  }
  if (k.input !== undefined && k.input !== null && k.input !== '') {
    const obj = String(k.object ?? '')
    if (!obj) fail(`${where}: input needs "object", the one with the geometry graph.`)
    const o = (layer.scene as unknown as { getObject?: (id: string) => ObjectData | undefined } | null)?.getObject?.(obj)
    if (!o) fail(`${where}: there is no 3D object "${obj}" on layer "${layer.name}".`)
    const plain = (s: string): string => s.toLowerCase().replace(/[\s_-]/g, '')
    const all = graphChannels(o!).filter((c) => !k.step || c.key.split(':')[2] === k.step), hit = all.find((c) => plain(c.name) === plain(String(k.input)))
    if (!hit) fail(`${where}: the geometry nodes of "${o!.name}" have no input "${String(k.input)}" to key (${all.map((c) => c.name).join(', ') || 'none'}).`)
    return hit!.key
  }
  if (k.object !== undefined && k.object !== null && k.object !== '') {
    if (layer.kind !== '3d') fail(`${where}: "${layer.name}" is not a 3D layer, so it has no object "${String(k.object)}".`)
    const p = (OBJ_ALIASES[prop] ?? prop) as ObjProp
    if (!(OBJ_PROPS as readonly string[]).includes(p)) fail(`${where}.property "${prop}" is not a 3D object property. Use one of: ${OBJ_PROPS.join(', ')}.`)
    if (!layerHasObject(layer, String(k.object))) fail(`${where}: there is no 3D object "${String(k.object)}" on layer "${layer.name}".`)
    return objKey(String(k.object), p)
  }
  if (k.effect !== undefined && k.effect !== null && k.effect !== '') {
    const ref = String(k.effect)
    const f = layer.fx.find((x) => x.id === ref) ?? layer.fx.find((x) => x.type === ref)
    if (!f) fail(`${where}: layer "${layer.name}" has no effect "${ref}". Add it first with set_layer_effects. Its effects: ${layer.fx.map((x) => `${x.id} (${x.type})`).join(', ') || 'none'}.`)
    const p = fxDef(f!.type)?.params.find((x) => x.key === prop)
    if (!p || p.kind !== 'number') {
      fail(`${where}.property "${prop}" is not a numeric setting of ${f!.type}. Use one of: ${(fxDef(f!.type)?.params ?? []).filter((x) => x.kind === 'number').map((x) => x.key).join(', ')}.`)
    }
    return fxKey(f!.id, prop)
  }
  if (isPropId(prop)) return prop
  if ((SCENE_PROPS as readonly string[]).includes(prop)) {
    if (layer.kind !== '3d') fail(`${where}.property "${prop}" only works on 3D layers.`)
    return sceneKey(prop as SceneProp)
  }
  return fail(`${where}.property "${prop}" is unknown. Layer properties: ${PROP_IDS.join(', ')}. On a 3D layer also ${SCENE_PROPS.join(', ')}, or give "object" for ${OBJ_PROPS.join(', ')}, or "effect" for an effect's settings.`)
}

function layerHasObject(layer: Layer, id: string): boolean {
  const s = layer.scene as unknown as { hasObject?: (id: string) => boolean; getGroup?: (id: string) => unknown; getBone?: (id: string) => unknown } | null
  // Groups animate like objects: position, turn, scale and opacity; bones take their pose.
  return !!s?.hasObject?.(id) || !!s?.getGroup?.(id) || !!s?.getBone?.(id)
}

function parsePath(layer: Layer, raw: PathInput, shift: number): { path: MotionPath; object?: string } {
  let d = typeof raw.d === 'string' ? raw.d.trim() : ''
  if (!d && Array.isArray(raw.points)) {
    const pts = (raw.points as unknown[]).map((pt, i) => {
      if (Array.isArray(pt) && pt.length >= 2) return { x: num(pt[0], `path.points[${i}][0]`), y: num(pt[1], `path.points[${i}][1]`) }
      const o = pt as { x?: unknown; y?: unknown }
      return { x: num(o?.x, `path.points[${i}].x`), y: num(o?.y, `path.points[${i}].y`) }
    })
    if (pts.length < 2) fail('path.points needs at least two points.')
    d = smoothPathData(pts, raw.closed === true)
  }
  if (!d) fail('path needs "d" (SVG path data in canvas pixels) or "points".')
  if (!isValidPath(d)) fail(`path.d draws nothing: "${d.slice(0, 80)}". Use SVG path data such as "M 100 400 C 300 100, 600 700, 900 300".`)
  const cycles = raw.cycles === undefined ? 0 : Math.max(0, Math.min(24, Math.round(num(raw.cycles, 'path.cycles'))))
  const start = raw.start === undefined ? 0 : num(raw.start, 'path.start')
  const end = raw.end === undefined ? Math.max(start + 0.1, editor.motion.duration) : num(raw.end, 'path.end')
  if (end <= start && cycles === 0) fail('path.end must be after path.start.')
  const object = raw.object === undefined || raw.object === null || raw.object === '' ? undefined : String(raw.object)
  if (object && !layerHasObject(layer, object)) fail(`path.object: there is no 3D object "${object}" on layer "${layer.name}".`)
  return {
    path: { d, start: start + shift, end: end + shift, ease: ease(raw.easing, 'path.easing') ?? 'ease-in-out', orient: raw.orient === true, cycles },
    object
  }
}

/**
 * Animates one layer. `shift` delays every time (stagger). Runs inside a
 * batch (one undo step).
 */
function animateOne(layer: Layer, p: Params, shift: number, notes: string[]): void {
  const keys = (p.keyframes ?? []) as KeyInput[]
  const loops = (p.loops ?? []) as LoopInput[]
  const presets = (typeof p.preset === 'string' ? [{ name: p.preset }] : p.presets ?? []) as PresetInput[]
  if (!Array.isArray(keys) || !Array.isArray(loops) || !Array.isArray(presets)) fail('keyframes, loops and presets must be arrays.')

  // Validate everything before changing anything.
  const parsedKeys = keys.map((k, i) => {
    const key = channelFor(layer, k, i)
    const t = keyTime(k, `keyframes[${i}]`)
    return { key, t: t + shift, v: num(k.value, `keyframes[${i}].value`), ease: ease(k.easing, `keyframes[${i}].easing`) }
  })
  const parsedLoops = loops.map((l, i) => {
    const def = effectDef(String(l.type ?? '') as EffectType)
    if (!def) return fail(`loops[${i}].type "${String(l.type)}" is unknown. Use one of: ${EFFECTS.map((e) => e.type).join(', ')}.`)
    if (def.only3d && layer.kind !== '3d') fail(`loops[${i}]: ${def.type} only works on 3D layers.`)
    const params: Record<string, number | string> = {}
    for (const pd of def.params) {
      const v = l[pd.key]
      if (v === undefined) continue
      if (pd.options) {
        if (!pd.options.some((o) => o.value === v)) fail(`loops[${i}].${pd.key} must be one of: ${pd.options.map((o) => o.value).join(', ')}.`)
        params[pd.key] = String(v)
      } else {
        const n = num(v, `loops[${i}].${pd.key}`)
        params[pd.key] = Math.min(pd.max, Math.max(pd.min, pd.step >= 1 ? Math.round(n) : n))
      }
    }
    return { type: def.type, params }
  })
  const parsedPresets = presets.map((pr, i) => {
    const name = String(pr.name ?? '')
    if (!PRESETS.some((x) => x.id === name)) fail(`presets[${i}].name "${name}" is unknown. Use one of: ${PRESETS.map((x) => x.id).join(', ')}.`)
    return {
      name,
      time: (pr.time === undefined && pr.beat === undefined ? M.useMotion.getState().time : keyTime(pr, `presets[${i}]`)) + shift,
      duration: pr.duration === undefined ? undefined : num(pr.duration, `presets[${i}].duration`)
    }
  })
  const pathIn = p.path as PathInput | null | undefined
  const parsedPath = pathIn ? parsePath(layer, pathIn, shift) : null
  let pivot: { x: number; y: number } | null | undefined
  if (p.pivot === null) pivot = null
  else if (p.pivot !== undefined) {
    const pv = p.pivot as { x?: unknown; y?: unknown }
    pivot = { x: num(pv.x, 'pivot.x'), y: num(pv.y, 'pivot.y') }
  }
  const parallax = p.parallax === undefined ? undefined : num(p.parallax, 'parallax')
  const drivers = (p.drivers ?? []) as (KeyInput & { expression?: unknown })[]
  if (!Array.isArray(drivers)) fail('drivers must be an array.')
  const parsedDrivers = drivers.map((d, i) => {
    const key = channelFor(layer, d, i, 'drivers')
    if (d.expression === null || d.expression === '') return { key, src: null }
    if (typeof d.expression !== 'string') return fail(`drivers[${i}].expression must be text such as "sin(t * 2) * 30", or null to remove the driver.`)
    const bad = checkExpr(d.expression)
    if (bad) fail(`drivers[${i}].expression: ${bad}`)
    for (const m of d.expression.matchAll(/ch\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!parseChannel(m[1])) fail(`drivers[${i}].expression reads ch('${m[1]}'), which is not a channel. Use a layer property (x, rotation), obj:<object id>:<property> or scene:<property>.`)
    }
    return { key, src: d.expression }
  })
  const nothing = !parsedKeys.length && !parsedLoops.length && !parsedPresets.length && p.clear !== true && p.tile === undefined &&
    pathIn === undefined && pivot === undefined && parallax === undefined && !parsedDrivers.length
  if (nothing) fail('Nothing to do: give keyframes, loops, presets, path, pivot, parallax, drivers, clear or tile.')

  if (p.clear === true) layer.motion = null
  const latest = Math.max(
    0,
    ...parsedKeys.map((k) => k.t),
    ...parsedPresets.map((x) => x.time + (x.duration ?? PRESETS.find((pp) => pp.id === x.name)!.duration)),
    parsedPath && parsedPath.path.cycles === 0 ? parsedPath.path.end : 0
  )
  if (latest > editor.motion.duration + 1e-6) {
    M.setDoc({ duration: Math.min(MAX_DURATION, Math.ceil(latest * 10) / 10) })
    notes.push(`The timeline was lengthened to ${editor.motion.duration} s to fit.`)
  }
  if (parsedKeys.length) M.addKeys(layer, parsedKeys)
  for (const l of parsedLoops) M.addEffect(layer, l.type, l.params)
  for (const x of parsedPresets) M.applyPreset(layer, x.name, x.time, x.duration)
  if (typeof p.tile === 'boolean') M.setTile(layer, p.tile)
  if (pathIn === null) M.setPath(layer, null)
  else if (parsedPath) M.setPath(layer, parsedPath.path, parsedPath.object)
  if (pivot !== undefined) M.setPivot(layer, pivot)
  if (parallax !== undefined) M.setParallax(layer, parallax)
  for (const d of parsedDrivers) M.setDriver(layer, d.key, d.src)
}

export function animateLayer(layer: Layer, p: Params): Record<string, unknown> {
  const notes: string[] = []
  M.batch(`Animate ${layer.name}`, () => animateOne(layer, p, 0, notes))
  return { ...(describeLayer(layer) ?? { layer: layer.name, cleared: true }), duration: editor.motion.duration, ...(notes.length ? { note: notes.join(' ') } : {}) }
}

/** The same animation on several layers, each starting `stagger` seconds after the last (one undo step). */
export function animateLayers(layers: Layer[], p: Params): Record<string, unknown> {
  const stagger = p.stagger === undefined ? 0 : num(p.stagger, 'stagger')
  const notes: string[] = []
  M.batch(`Animate ${layers.length} layers`, () => {
    layers.forEach((l, i) => animateOne(l, p, Math.max(0, stagger * i), notes))
  })
  return {
    animated: layers.map((l) => l.name),
    stagger,
    duration: editor.motion.duration,
    ...(notes.length ? { note: [...new Set(notes)].join(' ') } : {})
  }
}

/** Keyframes for the document camera (pan, zoom, rotate the whole picture). */
export function animateCamera(p: Params): Record<string, unknown> {
  const keys = (p.keyframes ?? []) as KeyInput[]
  if (!Array.isArray(keys)) fail('keyframes must be an array.')
  const parsed = keys.map((k, i) => {
    const prop = String(k.property ?? '')
    if (!(CAM_PROPS as readonly string[]).includes(prop)) fail(`keyframes[${i}].property "${prop}" is unknown. Use one of: ${CAM_PROPS.join(', ')}.`)
    const t = keyTime(k, `keyframes[${i}]`)
    return { key: prop, t, v: num(k.value, `keyframes[${i}].value`), ease: ease(k.easing, `keyframes[${i}].easing`) }
  })
  if (!parsed.length && p.clear !== true) fail('Nothing to do: give keyframes or clear.')
  const notes: string[] = []
  M.batch('Animate camera', () => {
    if (p.clear === true) delete editor.motion.camera
    const latest = Math.max(0, ...parsed.map((k) => k.t))
    if (latest > editor.motion.duration + 1e-6) {
      M.setDoc({ duration: Math.min(MAX_DURATION, Math.ceil(latest * 10) / 10) })
      notes.push(`The timeline was lengthened to ${editor.motion.duration} s to fit.`)
    }
    if (parsed.length) M.addKeys(null, parsed)
  })
  return { camera: cameraInfo() ?? 'at rest', duration: editor.motion.duration, ...(notes.length ? { note: notes.join(' ') } : {}) }
}

export function setTimeline(p: Params): Record<string, unknown> {
  const patch: Partial<{ duration: number; fps: number; loop: boolean }> = {}
  if (p.duration !== undefined) {
    const d = num(p.duration, 'duration')
    if (d <= 0 || d > MAX_DURATION) fail(`duration must be more than 0 and at most ${MAX_DURATION} seconds.`)
    patch.duration = d
  }
  if (p.fps !== undefined) {
    const f = num(p.fps, 'fps')
    if (!FPS_OPTIONS.includes(f)) fail(`fps must be one of ${FPS_OPTIONS.join(', ')}.`)
    patch.fps = f
  }
  if (p.loop !== undefined) patch.loop = p.loop === true
  if (Object.keys(patch).length) {
    M.setDoc(patch, 'Timeline settings')
    M.commit()
  }
  if (p.show === true || p.play === true) M.openMotion()
  if (p.show === false) M.closeMotion()
  if (p.time !== undefined) M.setTime(num(p.time, 'time'), true)
  if (p.play === true) M.play()
  if (p.play === false) M.pause()
  return timelineInfo()
}

function paintBackground(c: CanvasRenderingContext2D, w: number, h: number, background: string): void {
  if (background === 'white') {
    c.fillStyle = '#fff'
    c.fillRect(0, 0, w, h)
  } else if (background === 'checker') {
    const s = 12
    for (let y = 0; y < h; y += s) {
      for (let x = 0; x < w; x += s) {
        c.fillStyle = ((x / s + y / s) & 1) === 0 ? '#ffffff' : '#e6e6e6'
        c.fillRect(x, y, s, s)
      }
    }
  }
}

/** A PNG (base64) of the picture at `t` seconds. */
export function frameImage(t: number, maxSize: number, background: string): { data: string; width: number; height: number; scale: number } {
  const k = Math.min(1, maxSize / Math.max(editor.width, editor.height))
  const w = Math.max(1, Math.round(editor.width * k)), h = Math.max(1, Math.round(editor.height * k))
  const out = createCanvas(w, h)
  const c = ctx2d(out)
  paintBackground(c, w, h, background)
  c.setTransform(k, 0, 0, k, 0, 0)
  c.imageSmoothingQuality = 'high'
  renderFrame(c, editor.layers, Math.max(0, Math.min(editor.motion.duration, t)), editor.motion, editor.width, editor.height)
  return { data: out.toDataURL('image/png').replace(/^data:image\/png;base64,/, ''), width: w, height: h, scale: +k.toFixed(4) }
}

/** Several frames side by side in one PNG, so the AI sees the motion at a glance. */
export function contactSheet(times: number[], maxSize: number, background: string): { data: string; width: number; height: number; scale: number; columns: number } {
  const n = times.length
  const cols = Math.ceil(Math.sqrt(n * (editor.height / editor.width)) * 1.2) || 1
  const columns = Math.max(1, Math.min(n, cols))
  const rows = Math.ceil(n / columns)
  const k = Math.min(1, maxSize / Math.max(editor.width * columns, editor.height * rows))
  const fw = Math.max(1, Math.round(editor.width * k)), fh = Math.max(1, Math.round(editor.height * k))
  const gap = 4
  const out = createCanvas(columns * fw + (columns - 1) * gap, rows * fh + (rows - 1) * gap)
  const c = ctx2d(out)
  c.fillStyle = '#202020'
  c.fillRect(0, 0, out.width, out.height)
  times.forEach((t, i) => {
    const x = (i % columns) * (fw + gap), y = Math.floor(i / columns) * (fh + gap)
    c.save()
    c.beginPath()
    c.rect(x, y, fw, fh)
    c.clip()
    c.translate(x, y)
    paintBackground(c, fw, fh, background)
    c.scale(k, k)
    renderFrame(c, editor.layers, Math.max(0, Math.min(editor.motion.duration, t)), editor.motion, editor.width, editor.height)
    c.restore()
    c.fillStyle = 'rgba(0,0,0,0.6)'
    c.fillRect(x, y, 54, 18)
    c.fillStyle = '#fff'
    c.font = '12px sans-serif'
    c.fillText(`${t.toFixed(2)}s`, x + 5, y + 13)
  })
  return { data: out.toDataURL('image/png').replace(/^data:image\/png;base64,/, ''), width: out.width, height: out.height, scale: +k.toFixed(4), columns }
}

export async function exportToPath(path: string, p: Params, job?: JobContext): Promise<Record<string, unknown>> {
  const ext = path.split('.').pop()?.toLowerCase()
  const format = (ext === 'mp4' || ext === 'webm' || ext === 'gif' ? ext : null) as AnimFormat | null
  if (!format) fail('The file name must end in .mp4, .webm or .gif.')
  if (!formatSupported(format!)) fail(`This system can't record ${format!.toUpperCase()}. Use ${format === 'mp4' ? '.webm' : '.mp4'} or .gif.`)
  if (!editor.layers.some((l) => l.motion || l.generator) && !editor.motion.camera && !sequenceOn()) fail('Nothing is animated yet. Use animate_layer first, or put clips in a sequence (edit_sequence).')
  const api = window.sxpaint
  if (!api) fail('Exporting needs the sxpaint desktop app.')
  const scale = p.scale === undefined ? (format === 'gif' ? 0.5 : 1) : Math.min(1, Math.max(0.1, num(p.scale, 'scale')))
  const repeat = p.repeat === undefined ? 1 : Math.min(10, Math.max(1, Math.round(num(p.repeat, 'repeat'))))
  M.pause()
  // Read before the work starts: what is exported is the animation as it is now.
  const seq = sequenceOn(), { fps } = editor.motion
  const heard = !!editor.motion.audio || (seq && mixPlan(editor.motion.sequence!).length > 0)
  const duration = Math.round(exportLength() * (format === 'gif' ? 1 : repeat) * 1000) / 1000
  const bytes = await exportAnimation({
    format: format!,
    scale,
    repeat,
    background: format === 'gif' && p.transparent === true ? null : '#ffffff',
    onProgress: job ? (done) => job.progress(done * 0.95, 'encoding frames') : undefined,
    signal: job?.signal
  })
  job?.progress(0.97, 'writing the file')
  await api!.writeFile(path, bytes)
  return {
    saved: path,
    format,
    bytes: bytes.length,
    duration,
    fps,
    ...(seq ? { sequence: true } : {}),
    ...(heard && format !== 'gif' ? { sound: lastExportHadSound } : {})
  }
}

async function pngBytes(c: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((res) => c.toBlob(res, 'image/png'))
  if (!blob) throw new Error('A frame could not be encoded as PNG.')
  return new Uint8Array(await blob.arrayBuffer())
}

/** PNG sequence or sprite sheet of the animation, for games and the web. */
export async function exportFrames(folder: string, p: Params, job?: JobContext): Promise<Record<string, unknown>> {
  const api = window.sxpaint
  if (!api) fail('Exporting needs the sxpaint desktop app.')
  const mode = p.mode === 'sprite-sheet' ? 'sprite-sheet' : 'sequence'
  const scale = p.scale === undefined ? 1 : Math.min(1, Math.max(0.05, num(p.scale, 'scale')))
  const fps = p.fps === undefined ? editor.motion.fps : Math.max(1, Math.min(60, Math.round(num(p.fps, 'fps'))))
  const times = frameTimes(fps)
  if (times.length > 1200) fail(`That is ${times.length} frames; lower fps or shorten the timeline (at most 1200).`)
  const w = Math.max(1, Math.round(editor.width * scale)), h = Math.max(1, Math.round(editor.height * scale))
  const transparent = p.transparent !== false
  const frame = createCanvas(w, h)
  const fc = ctx2d(frame)
  const draw = (t: number): void => {
    fc.setTransform(1, 0, 0, 1, 0, 0)
    fc.clearRect(0, 0, w, h)
    if (!transparent) {
      fc.fillStyle = '#ffffff'
      fc.fillRect(0, 0, w, h)
    }
    fc.setTransform(w / editor.width, 0, 0, h / editor.height, 0, 0)
    renderFrame(fc, editor.layers, t, editor.motion, editor.width, editor.height)
  }
  M.pause()
  const sep = folder.includes('\\') ? '\\' : '/'
  const base = folder.replace(/[\\/]+$/, '')
  const stem = String(p.name ?? 'frame').replace(/[^\w.-]+/g, '-') || 'frame'
  if (mode === 'sequence') {
    const digits = String(times.length).length
    for (let i = 0; i < times.length; i++) {
      checkCancelled(job?.signal)
      job?.progress(i / times.length, `frame ${i + 1} of ${times.length}`)
      draw(times[i])
      await api!.writeFile(`${base}${sep}${stem}_${String(i).padStart(Math.max(4, digits), '0')}.png`, await pngBytes(frame))
    }
    return { folder: base, frames: times.length, fps, width: w, height: h, files: `${stem}_0000.png …` }
  }
  const columns = p.columns === undefined ? Math.ceil(Math.sqrt(times.length)) : Math.max(1, Math.round(num(p.columns, 'columns')))
  const rows = Math.ceil(times.length / columns)
  if (columns * w > 16384 || rows * h > 16384) fail(`The sheet would be ${columns * w}x${rows * h} px; lower scale or fps.`)
  const sheet = createCanvas(columns * w, rows * h)
  const sc = ctx2d(sheet)
  for (let i = 0; i < times.length; i++) {
    checkCancelled(job?.signal)
    job?.progress((i / times.length) * 0.9, `frame ${i + 1} of ${times.length}`)
    draw(times[i])
    sc.drawImage(frame, (i % columns) * w, Math.floor(i / columns) * h)
    // Let get_job and cancel_job through between frames.
    if (i % 8 === 7) await new Promise((r) => setTimeout(r, 0))
  }
  job?.progress(0.92, 'writing the sheet')
  const file = `${base}${sep}${stem}.png`
  await api!.writeFile(file, await pngBytes(sheet))
  const meta = { image: `${stem}.png`, frames: times.length, fps, frame_width: w, frame_height: h, columns, rows, loop: editor.motion.loop }
  await api!.writeFile(`${base}${sep}${stem}.json`, new TextEncoder().encode(JSON.stringify(meta, null, 2)))
  return { sheet: file, ...meta }
}

export { parseChannel }
