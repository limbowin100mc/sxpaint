// The animation model. A layer animates through keyframed channels (Figma
// Motion style: a value per keyframe, easing on the segment that follows it)
// plus loops: procedural motions that repeat a whole number of times per
// timeline, so a looping animation always ends exactly where it began.
//
// A channel is anything with a number that can change over time:
//   "x", "rotation", …        a layer property (PropId)
//   "obj:<id>:<prop>"         a 3D object on a 3D layer (ObjProp)
//   "scene:<prop>"            a 3D layer's lights and camera (SceneProp)
//   "fx:<id>:<param>"         a numeric setting of a live layer effect
// The document camera lives on DocMotion.camera with keys "x", "y", "zoom"
// and "rotation".
//
// Pure data and math only; no editor or DOM dependencies (paths are measured
// through the DOM in path.ts).

import { compileExpr } from './expr'
import { DEFAULT_EASE, easeFn, type EaseId } from './easing'
import { pointOnPath } from './path'
import { cloneSequence, type Sequence } from './sequence'

// ── Keyframes ─────────────────────────────────────────────────────────────

export interface Keyframe {
  id: string
  /** Seconds from the start of the timeline. */
  t: number
  v: number
  /** Easing of the segment from this keyframe to the next one. */
  ease: EaseId
}

export type Tracks = Record<string, Keyframe[]>

// ── Document timeline ─────────────────────────────────────────────────────

export interface DocMotion {
  /** Timeline length in seconds. */
  duration: number
  /** Frames per second for snapping and export. */
  fps: number
  /** Play from the start again when the end is reached. */
  loop: boolean
  /** The document camera's keyframes: x, y (pan, px), zoom (multiplier), rotation (degrees). */
  camera?: Tracks
  /** The soundtrack: playback, beat markers and sound in video exports. */
  audio?: DocAudio
  /** Reusable clips and the pose library, for rigs (played by layer strips). */
  actions?: ActionData[]
  /** Clip-timeline video editing: tracks of videos, pictures, sounds and clips of this animation (sequence.ts). */
  sequence?: Sequence
}

/**
 * A clip of bone motion, or one pose (the pose library). Channels are keyed
 * `<bone name>:<prop>` (props as for objects: rotation_z, x, scale…), so a
 * clip plays on any rig whose bones have those names.
 */
export interface ActionData {
  id: string
  name: string
  kind: 'action' | 'pose'
  /** Seconds; 0 for a pose. */
  length: number
  channels: Tracks
}

/** An action placed on a 3D layer's timeline, playing on one rig. */
export interface StripData {
  id: string
  action: string
  /** The rig (a 3D group with bones) it moves. */
  rig: string
  /** Timeline seconds where it starts. */
  start: number
  /** Plays this many times end to end. Default 1. */
  repeat?: number
  /** Playback speed. Default 1. */
  speed?: number
  /** How strongly it moves the bones, 0 to 1. Default 1. */
  influence?: number
  /** Seconds to fade in and out. */
  blendIn?: number
  blendOut?: number
  /** replace (default) mixes toward the clip; add puts the clip on top of what is there. */
  mode?: 'replace' | 'add'
  /** How long a pose strip holds, seconds. Default 1. */
  hold?: number
  muted?: boolean
}

/** How long a strip runs on the timeline. */
export function stripLength(s: StripData, a: ActionData | undefined): number {
  if (!a || a.kind === 'pose' || a.length <= 0) return Math.max(1 / 60, s.hold ?? 1)
  return (a.length / Math.max(0.01, s.speed ?? 1)) * Math.max(0.01, s.repeat ?? 1)
}

/** The props an action channel can drive. */
export const ACTION_PROPS = ['x', 'y', 'z', 'rotation_x', 'rotation_y', 'rotation_z', 'scale'] as const

/** Splits an action channel key into its bone name and prop. */
export function actionChannel(key: string): { bone: string; prop: ObjProp } | null {
  const i = key.lastIndexOf(':')
  if (i <= 0) return null
  const prop = key.slice(i + 1)
  if (!(ACTION_PROPS as readonly string[]).includes(prop)) return null
  return { bone: key.slice(0, i), prop: prop as ObjProp }
}

export function cloneAction(a: ActionData): ActionData {
  return { ...a, channels: cloneTracks(a.channels) }
}

/** A soundtrack. Its bytes live in the document's asset store under `asset`. */
export interface DocAudio {
  asset: string
  name: string
  /** Seconds into the timeline where the sound starts (negative skips its start). */
  offset: number
  /** Loudness, 0 to 2. */
  gain: number
  /** Length of the sound in seconds. */
  length: number
  /** Beat times in timeline seconds, sorted (found by beat detection or set by hand). */
  beats?: number[]
  /** Tempo in beats per minute, when the beats are even. */
  bpm?: number
  /** Beats per bar, for bar numbers and bar snapping. Default 4. */
  beatsPerBar?: number
  /** Loudness envelope for the timeline waveform: peak per 1/50 s, 0 to 1. */
  peaks?: number[]
}

export const defaultDocMotion = (): DocMotion => ({ duration: 5, fps: 30, loop: true })

export function cloneTracks(t: Tracks | undefined): Tracks {
  const out: Tracks = {}
  for (const [k, keys] of Object.entries(t ?? {})) out[k] = keys.map((key) => ({ ...key }))
  return out
}

export function cloneDocMotion(d: DocMotion): DocMotion {
  const out: DocMotion = { duration: d.duration, fps: d.fps, loop: d.loop }
  if (d.camera && Object.keys(d.camera).length) out.camera = cloneTracks(d.camera)
  if (d.audio) out.audio = { ...d.audio, ...(d.audio.beats ? { beats: [...d.audio.beats] } : {}), ...(d.audio.peaks ? { peaks: [...d.audio.peaks] } : {}) }
  if (d.actions?.length) out.actions = d.actions.map(cloneAction)
  if (d.sequence) out.sequence = cloneSequence(d.sequence)
  return out
}

export const FPS_OPTIONS = [12, 15, 24, 25, 30, 50, 60]
export const MAX_DURATION = 120

// ── Channel definitions ───────────────────────────────────────────────────

export interface ChannelDef {
  id: string
  label: string
  unit: string
  /** Rest value (no change). Channels that mirror an object's own value have none. */
  rest: number
  min: number
  max: number
  /** Step in stored units. */
  step: number
  /** Stored value × display = shown value (0..1 → %). */
  display: number
}

export type PropId =
  | 'x' | 'y' | 'scale' | 'scale_x' | 'scale_y' | 'rotation' | 'skew_x' | 'skew_y'
  | 'opacity' | 'blur' | 'hue' | 'brightness' | 'saturation' | 'contrast'

export interface PropDef extends ChannelDef {
  id: PropId
  group: 'Transform' | 'Look'
}

export const PROPS: PropDef[] = [
  { id: 'x', label: 'Move X', unit: 'px', rest: 0, min: -20000, max: 20000, step: 1, display: 1, group: 'Transform' },
  { id: 'y', label: 'Move Y', unit: 'px', rest: 0, min: -20000, max: 20000, step: 1, display: 1, group: 'Transform' },
  { id: 'scale', label: 'Scale', unit: '%', rest: 1, min: 0, max: 20, step: 0.01, display: 100, group: 'Transform' },
  { id: 'scale_x', label: 'Scale X', unit: '%', rest: 1, min: -20, max: 20, step: 0.01, display: 100, group: 'Transform' },
  { id: 'scale_y', label: 'Scale Y', unit: '%', rest: 1, min: -20, max: 20, step: 0.01, display: 100, group: 'Transform' },
  { id: 'rotation', label: 'Rotation', unit: '°', rest: 0, min: -36000, max: 36000, step: 1, display: 1, group: 'Transform' },
  { id: 'skew_x', label: 'Skew X', unit: '°', rest: 0, min: -85, max: 85, step: 0.5, display: 1, group: 'Transform' },
  { id: 'skew_y', label: 'Skew Y', unit: '°', rest: 0, min: -85, max: 85, step: 0.5, display: 1, group: 'Transform' },
  { id: 'opacity', label: 'Opacity', unit: '%', rest: 1, min: 0, max: 1, step: 0.01, display: 100, group: 'Look' },
  { id: 'blur', label: 'Blur', unit: 'px', rest: 0, min: 0, max: 200, step: 0.5, display: 1, group: 'Look' },
  { id: 'hue', label: 'Hue shift', unit: '°', rest: 0, min: -3600, max: 3600, step: 1, display: 1, group: 'Look' },
  { id: 'brightness', label: 'Brightness', unit: '%', rest: 1, min: 0, max: 5, step: 0.01, display: 100, group: 'Look' },
  { id: 'saturation', label: 'Saturation', unit: '%', rest: 1, min: 0, max: 5, step: 0.01, display: 100, group: 'Look' },
  { id: 'contrast', label: 'Contrast', unit: '%', rest: 1, min: 0, max: 5, step: 0.01, display: 100, group: 'Look' }
]

export const PROP_IDS = PROPS.map((p) => p.id)
export const propDef = (id: PropId): PropDef => PROPS.find((p) => p.id === id)!
export const isPropId = (k: string): k is PropId => (PROP_IDS as string[]).includes(k)

/** 3D object channels. Positions are canvas pixels, rotations degrees (z clockwise). */
export const OBJ_PROPS = ['x', 'y', 'z', 'rotation_x', 'rotation_y', 'rotation_z', 'scale', 'opacity'] as const
export type ObjProp = (typeof OBJ_PROPS)[number]

export const OBJ_DEFS: Record<ObjProp, Omit<ChannelDef, 'id'>> = {
  x: { label: 'X', unit: 'px', rest: 0, min: -50000, max: 50000, step: 1, display: 1 },
  y: { label: 'Y', unit: 'px', rest: 0, min: -50000, max: 50000, step: 1, display: 1 },
  z: { label: 'Depth', unit: 'px', rest: 0, min: -50000, max: 50000, step: 1, display: 1 },
  rotation_x: { label: 'Tilt (X)', unit: '°', rest: 0, min: -36000, max: 36000, step: 1, display: 1 },
  rotation_y: { label: 'Turn (Y)', unit: '°', rest: 0, min: -36000, max: 36000, step: 1, display: 1 },
  rotation_z: { label: 'Spin (Z)', unit: '°', rest: 0, min: -36000, max: 36000, step: 1, display: 1 },
  scale: { label: 'Scale', unit: '%', rest: 1, min: 0, max: 50, step: 0.01, display: 100 },
  opacity: { label: 'Opacity', unit: '%', rest: 1, min: 0, max: 1, step: 0.01, display: 100 }
}

/** A 3D layer's lights and camera. */
export const SCENE_PROPS = ['light_direction', 'light_intensity', 'camera_yaw', 'camera_pitch', 'camera_zoom', 'camera'] as const
export type SceneProp = (typeof SCENE_PROPS)[number]

export const SCENE_DEFS: Record<SceneProp, Omit<ChannelDef, 'id'>> = {
  light_direction: { label: 'Light direction', unit: '°', rest: 315, min: -36000, max: 36000, step: 1, display: 1 },
  light_intensity: { label: 'Light intensity', unit: '%', rest: 1, min: 0, max: 2, step: 0.01, display: 100 },
  camera_yaw: { label: 'Camera orbit', unit: '°', rest: 0, min: -36000, max: 36000, step: 1, display: 1 },
  camera_pitch: { label: 'Camera height', unit: '°', rest: 0, min: -85, max: 85, step: 1, display: 1 },
  camera_zoom: { label: 'Camera zoom', unit: '%', rest: 1, min: 0.1, max: 10, step: 0.01, display: 100 },
  /** Which camera object the layer renders through, by its shot number (0: the layer's own view). Switches, never blends. */
  camera: { label: 'Camera', unit: '', rest: 0, min: 0, max: 999, step: 1, display: 1 }
}

/** The document camera. */
export const CAM_PROPS = ['x', 'y', 'zoom', 'rotation'] as const
export type CamProp = (typeof CAM_PROPS)[number]

export const CAM_DEFS: Record<CamProp, Omit<ChannelDef, 'id'>> = {
  x: { label: 'Camera X', unit: 'px', rest: 0, min: -50000, max: 50000, step: 1, display: 1 },
  y: { label: 'Camera Y', unit: 'px', rest: 0, min: -50000, max: 50000, step: 1, display: 1 },
  zoom: { label: 'Camera zoom', unit: '%', rest: 1, min: 0.05, max: 20, step: 0.01, display: 100 },
  rotation: { label: 'Camera rotation', unit: '°', rest: 0, min: -36000, max: 36000, step: 1, display: 1 }
}

export const objKey = (id: string, p: ObjProp): string => `obj:${id}:${p}`
/** A shape key's weight on a 3D object. */
export const shapeKey = (objectId: string, keyId: string): string => `shape:${objectId}:${keyId}`

export const SHAPE_DEF: Omit<ChannelDef, 'id'> = { label: 'Shape key', unit: '%', rest: 0, min: -1, max: 2, step: 0.01, display: 100 }
/** An input of an object's geometry graph; `part`: which number of a vector or colour. */
export const graphKey = (objectId: string, stepId: string, input: string, part?: number): string =>
  `geo:${objectId}:${stepId}:${encodeURIComponent(input)}${part === undefined ? '' : `:${part}`}`
export const GRAPH_DEF: Omit<ChannelDef, 'id'> = { label: 'Geometry input', unit: '', rest: 0, min: -1e6, max: 1e6, step: 0.01, display: 1 }
export const sceneKey = (p: SceneProp): string => `scene:${p}`
export const fxKey = (id: string, param: string): string => `fx:${id}:${param}`

export type Channel =
  | { kind: 'prop'; prop: PropId }
  | { kind: 'obj'; id: string; prop: ObjProp }
  | { kind: 'scene'; prop: SceneProp }
  | { kind: 'fx'; id: string; param: string }
  | { kind: 'shape'; id: string; key: string }
  | { kind: 'geo'; id: string; step: string; input: string; part?: number }

/** What only a 3D layer has. */
/** A layer's keyframes, drivers and paths with the ids of what they move renamed (a copied 3D layer's objects get new ones). */
export function renameTargets(m: LayerMotion, ids: ReadonlyMap<string, string>): void {
  const key = (k: string): string => {
    const p = k.split(':')
    if (p.length < 3 || !['obj', 'shape', 'geo'].includes(p[0])) return k
    p[1] = ids.get(p[1]) ?? p[1]
    if (p[0] === 'geo') p[2] = ids.get(p[2]) ?? p[2]
    return p.join(':')
  }
  const all = <T>(r: Record<string, T>, to: (k: string) => string): Record<string, T> => Object.fromEntries(Object.entries(r).map(([k, v]) => [to(k), v]))
  m.tracks = all(m.tracks, key)
  if (m.drivers) m.drivers = Object.fromEntries(Object.entries(m.drivers).map(([k, src]) => [key(k), src.replace(/(ch\(\s*(['"]))([^'"]+)\2/g, (_, open: string, q: string, name: string) => `${open}${key(name)}${q}`)]))
  if (m.objPaths) m.objPaths = all(m.objPaths, (id) => ids.get(id) ?? id)
  if (m.strips) m.strips = m.strips.map((s) => ({ ...s, rig: ids.get(s.rig) ?? s.rig }))
}

export const is3dChannel = (ch: Channel): boolean => ch.kind === 'obj' || ch.kind === 'scene' || ch.kind === 'shape' || ch.kind === 'geo'

export function parseChannel(key: string): Channel | null {
  if (isPropId(key)) return { kind: 'prop', prop: key }
  const parts = key.split(':')
  if (parts[0] === 'obj' && parts.length === 3 && (OBJ_PROPS as readonly string[]).includes(parts[2])) {
    return { kind: 'obj', id: parts[1], prop: parts[2] as ObjProp }
  }
  if (parts[0] === 'scene' && parts.length === 2 && (SCENE_PROPS as readonly string[]).includes(parts[1])) {
    return { kind: 'scene', prop: parts[1] as SceneProp }
  }
  if (parts[0] === 'fx' && parts.length === 3 && parts[1] && parts[2]) return { kind: 'fx', id: parts[1], param: parts[2] }
  if (parts[0] === 'shape' && parts.length === 3 && parts[1] && parts[2]) return { kind: 'shape', id: parts[1], key: parts[2] }
  if (parts[0] === 'geo' && (parts.length === 4 || (parts.length === 5 && /^[0-2]$/.test(parts[4]))) && parts[1] && parts[2] && parts[3]) {
    try {
      return { kind: 'geo', id: parts[1], step: parts[2], input: decodeURIComponent(parts[3]), ...(parts.length === 5 ? { part: +parts[4] } : {}) }
    } catch {
      return null
    }
  }
  return null
}

/** A value as shown in the interface: "45%", "12°", "-30". */
export function formatChannel(def: Pick<ChannelDef, 'step' | 'display' | 'unit'>, v: number): string {
  const decimals = def.step * def.display < 1 ? 1 : 0
  const unit = def.unit === '°' || def.unit === '%' ? def.unit : ''
  return `${+(v * def.display).toFixed(decimals)}${unit}`
}

export function formatValue(prop: PropId, v: number): string {
  return formatChannel(propDef(prop), v)
}

// ── Motion paths ──────────────────────────────────────────────────────────

export interface MotionPath {
  /** SVG path data in canvas pixels. */
  d: string
  /** Seconds. A one-way trip runs from start to end; ignored when cycles > 0. */
  start: number
  end: number
  ease: EaseId
  /** Turn to face the direction of travel. */
  orient: boolean
  /** Laps per timeline loop (a closed path loops seamlessly); 0 travels once. */
  cycles: number
}

export function clonePath(p: MotionPath | undefined): MotionPath | undefined {
  return p ? { ...p } : undefined
}

/** How far along the path (0..1) at time t. */
export function pathProgress(p: MotionPath, t: number, duration: number): number {
  if (p.cycles > 0) {
    const u = (p.cycles * t) / Math.max(1e-6, duration)
    return u - Math.floor(u)
  }
  const span = p.end - p.start
  if (span <= 1e-6) return t >= p.end ? 1 : 0
  const k = Math.min(1, Math.max(0, (t - p.start) / span))
  return easeFn(p.ease)(k)
}

// ── Loops ─────────────────────────────────────────────────────────────────

export type EffectType =
  | 'drift' | 'wave' | 'float' | 'sway' | 'pulse' | 'spin' | 'hue' | 'flicker' | 'shake' | 'shimmer' | 'turntable'
  | 'oscillate' | 'wiggle' | 'orbit'

export interface ParamDef {
  key: string
  label: string
  min: number
  max: number
  step: number
  def: number | string
  unit?: string
  /** Choices for a text parameter. */
  options?: { value: string; label: string }[]
}

export interface EffectDef {
  type: EffectType
  label: string
  /** One line for menus and tooltips. */
  hint: string
  params: ParamDef[]
  /** Only for 3D layers. */
  only3d?: boolean
}

const DIRECTIONS = [
  { value: 'right', label: 'Right' }, { value: 'left', label: 'Left' },
  { value: 'up', label: 'Up' }, { value: 'down', label: 'Down' },
  { value: 'up-right', label: 'Up right' }, { value: 'up-left', label: 'Up left' },
  { value: 'down-right', label: 'Down right' }, { value: 'down-left', label: 'Down left' }
]

const WAVEFORMS = [
  { value: 'sine', label: 'Sine' }, { value: 'triangle', label: 'Triangle' },
  { value: 'square', label: 'Square' }, { value: 'saw', label: 'Saw' }, { value: 'bounce', label: 'Bounce' }
]

const cycles = (def: number, label = 'Cycles per loop'): ParamDef => ({ key: 'cycles', label, min: 1, max: 24, step: 1, def })
const offset: ParamDef = { key: 'offset', label: 'Phase', min: 0, max: 100, step: 1, def: 0, unit: '%' }

export const EFFECTS: EffectDef[] = [
  {
    type: 'drift', label: 'Drift', hint: 'Scrolls the layer and tiles it seamlessly: clouds, stars, patterns.',
    params: [
      { key: 'direction', label: 'Direction', min: 0, max: 0, step: 0, def: 'left', options: DIRECTIONS },
      { key: 'cycles', label: 'Laps per loop', min: 1, max: 24, step: 1, def: 1 },
      offset
    ]
  },
  {
    type: 'wave', label: 'Waves', hint: 'Ripples the layer like water or heat haze.',
    params: [
      { key: 'amplitude', label: 'Height', min: 1, max: 200, step: 1, def: 12, unit: 'px' },
      { key: 'wavelength', label: 'Length', min: 8, max: 2000, step: 1, def: 220, unit: 'px' },
      { key: 'axis', label: 'Ripple', min: 0, max: 0, step: 0, def: 'horizontal', options: [
        { value: 'horizontal', label: 'Side to side' }, { value: 'vertical', label: 'Up and down' }
      ] },
      cycles(1),
      offset
    ]
  },
  {
    type: 'float', label: 'Float', hint: 'Bobs gently up and down.',
    params: [{ key: 'distance', label: 'Distance', min: 1, max: 400, step: 1, def: 14, unit: 'px' }, cycles(2), offset]
  },
  {
    type: 'sway', label: 'Sway', hint: 'Rocks back and forth around its center.',
    params: [{ key: 'angle', label: 'Angle', min: 1, max: 180, step: 1, def: 6, unit: '°' }, cycles(2), offset]
  },
  {
    type: 'pulse', label: 'Pulse', hint: 'Grows and shrinks, like breathing.',
    params: [{ key: 'amount', label: 'Amount', min: 1, max: 200, step: 1, def: 8, unit: '%' }, cycles(2), offset]
  },
  {
    type: 'spin', label: 'Spin', hint: 'Turns around its center.',
    params: [{ key: 'turns', label: 'Turns per loop', min: -12, max: 12, step: 1, def: 1 }, offset]
  },
  {
    type: 'hue', label: 'Hue cycle', hint: 'Shifts the colors around the color wheel.',
    params: [{ key: 'turns', label: 'Turns per loop', min: -12, max: 12, step: 1, def: 1 }, offset]
  },
  {
    type: 'flicker', label: 'Flicker', hint: 'Dips in brightness like a candle or neon sign.',
    params: [{ key: 'amount', label: 'Amount', min: 1, max: 100, step: 1, def: 45, unit: '%' }, cycles(3, 'Speed'), offset]
  },
  {
    type: 'shake', label: 'Shake', hint: 'Jitters in place.',
    params: [{ key: 'amount', label: 'Amount', min: 1, max: 100, step: 1, def: 4, unit: 'px' }, cycles(2, 'Speed'), offset]
  },
  {
    type: 'shimmer', label: 'Shimmer', hint: 'Brightens and dims smoothly, like a glow.',
    params: [{ key: 'amount', label: 'Amount', min: 1, max: 200, step: 1, def: 25, unit: '%' }, cycles(2), offset]
  },
  {
    type: 'turntable', label: 'Turntable', hint: 'Spins every 3D object on the layer in place.', only3d: true,
    params: [{ key: 'turns', label: 'Turns per loop', min: -12, max: 12, step: 1, def: 1 }, offset]
  },
  {
    type: 'wiggle', label: 'Wiggle', hint: 'Smooth, organic wandering, like After Effects\' wiggle().',
    params: [
      { key: 'amount', label: 'Move', min: 0, max: 400, step: 1, def: 12, unit: 'px' },
      { key: 'rotation', label: 'Turn', min: 0, max: 180, step: 0.5, def: 3, unit: '°' },
      { key: 'scale', label: 'Size', min: 0, max: 100, step: 1, def: 0, unit: '%' },
      cycles(3, 'Speed'),
      { key: 'seed', label: 'Seed', min: 0, max: 999, step: 1, def: 1 },
      offset
    ]
  },
  {
    type: 'orbit', label: 'Orbit', hint: 'Circles around where it is painted.',
    params: [
      { key: 'radius_x', label: 'Width', min: 0, max: 2000, step: 1, def: 40, unit: 'px' },
      { key: 'radius_y', label: 'Height', min: 0, max: 2000, step: 1, def: 40, unit: 'px' },
      { key: 'turns', label: 'Turns per loop', min: -12, max: 12, step: 1, def: 1 },
      offset
    ]
  },
  {
    type: 'oscillate', label: 'Oscillate', hint: 'Swings any property back and forth with a waveform.',
    params: [
      { key: 'property', label: 'Property', min: 0, max: 0, step: 0, def: 'y', options: PROPS.map((p) => ({ value: p.id, label: p.label })) },
      { key: 'waveform', label: 'Wave', min: 0, max: 0, step: 0, def: 'sine', options: WAVEFORMS },
      { key: 'amplitude', label: 'Amount', min: -5000, max: 5000, step: 0.01, def: 10 },
      cycles(2),
      offset
    ]
  }
]

export const effectDef = (type: EffectType): EffectDef | undefined => EFFECTS.find((e) => e.type === type)

export interface Effect {
  id: string
  type: EffectType
  on: boolean
  params: Record<string, number | string>
}

// ── A layer's animation ───────────────────────────────────────────────────

export interface LayerMotion {
  /** Keyframes per channel, sorted by time. */
  tracks: Tracks
  /** Static values for layer properties without keyframes. */
  base: Record<string, number>
  effects: Effect[]
  /** Repeat the layer edge to edge when it moves (seamless backgrounds). */
  tile: boolean
  /** The layer travels along this path (its pivot follows the line). */
  path?: MotionPath
  /** 3D objects travelling along paths, by object id. */
  objPaths?: Record<string, MotionPath>
  /** Fixed pivot for scale and rotation, in canvas pixels. Default: the middle of what is painted. */
  pivot?: { x: number; y: number }
  /** How strongly the document camera moves this layer: 1 normal, 0 fixed to the frame, 2 twice as near. */
  parallax?: number
  /** Channels computed by an expression (drivers), by channel key. */
  drivers?: Record<string, string>
  /** Actions playing on rigs (3D layers), in mixing order: later strips go on top. */
  strips?: StripData[]
}

export const emptyMotion = (): LayerMotion => ({ tracks: {}, base: {}, effects: [], tile: false })

export function cloneMotion(m: LayerMotion | null | undefined): LayerMotion | null {
  if (!m) return null
  const out: LayerMotion = {
    tracks: cloneTracks(m.tracks),
    base: { ...m.base },
    effects: m.effects.map((e) => ({ ...e, params: { ...e.params } })),
    tile: m.tile
  }
  if (m.path) out.path = { ...m.path }
  if (m.objPaths && Object.keys(m.objPaths).length) {
    out.objPaths = Object.fromEntries(Object.entries(m.objPaths).map(([k, p]) => [k, { ...p }]))
  }
  if (m.pivot) out.pivot = { ...m.pivot }
  if (m.parallax !== undefined && m.parallax !== 1) out.parallax = m.parallax
  if (m.drivers && Object.keys(m.drivers).length) out.drivers = { ...m.drivers }
  if (m.strips?.length) out.strips = m.strips.map((s) => ({ ...s }))
  return out
}

/** True when the motion changes nothing at any time. */
export function isEmptyMotion(m: LayerMotion | null | undefined): boolean {
  if (!m) return true
  const keyed = Object.values(m.tracks).some((k) => k && k.length > 0)
  const based = Object.entries(m.base).some(([k, v]) => v !== undefined && isPropId(k) && v !== propDef(k).rest)
  const pathed = !!m.path || (!!m.objPaths && Object.keys(m.objPaths).length > 0)
  const shaped = !!m.pivot || (m.parallax !== undefined && m.parallax !== 1)
  const driven = !!m.drivers && Object.keys(m.drivers).length > 0
  const stripped = !!m.strips?.length
  return !keyed && !based && !pathed && !shaped && !driven && !stripped && !m.effects.some((e) => e.on)
}

export function keyCount(m: LayerMotion | null | undefined): number {
  if (!m) return 0
  return Object.values(m.tracks).reduce((n, k) => n + (k?.length ?? 0), 0)
}

export function effectParam(e: Effect, key: string): number | string {
  const v = e.params[key]
  if (v !== undefined) return v
  return effectDef(e.type)?.params.find((p) => p.key === key)?.def ?? 0
}

const numParam = (e: Effect, key: string): number => Number(effectParam(e, key)) || 0

export function defaultParams(type: EffectType): Record<string, number | string> {
  return Object.fromEntries((effectDef(type)?.params ?? []).map((p) => [p.key, p.def]))
}

// ── Sampling ──────────────────────────────────────────────────────────────

export interface WaveSpec {
  amplitude: number
  wavelength: number
  phase: number
  axis: 'horizontal' | 'vertical'
}

/** The document camera at one moment, already scaled by the layer's parallax. */
export interface CamPose {
  x: number
  y: number
  zoom: number
  rotation: number
}

/** Animated values of one 3D object (only the animated ones are present). */
export type ObjAnim = Partial<Record<ObjProp, number>>

/** Animated values of a 3D layer: its objects, lights and camera. */
export interface SceneAnim {
  objects: Record<string, ObjAnim>
  values: Partial<Record<SceneProp, number>>
  /** Shape key weights by object id, then key id. */
  shapes?: Record<string, Record<string, number>>
  /** Geometry graph inputs by step id, then name: a number, or the moving parts of a vector or colour. */
  graphs?: Record<string, Record<string, number | (number | undefined)[]>>
  /** Seconds on the timeline, for point caches (cloth); set when the scene has any. */
  time?: number
}

/** Everything needed to draw a layer at one moment. */
export interface Pose {
  x: number
  y: number
  scale: number
  scale_x: number
  scale_y: number
  rotation: number
  skew_x: number
  skew_y: number
  opacity: number
  blur: number
  hue: number
  brightness: number
  saturation: number
  contrast: number
  wave: WaveSpec | null
  tile: boolean
  /** Extra turn of 3D objects around their vertical axis, radians. */
  spin3d: number
  /** Where the pivot travels to (a motion path), canvas pixels. */
  path: { x: number; y: number } | null
  /** The document camera, if it moves. */
  cam: CamPose | null
  /** Animated 3D objects, lights and camera. */
  scene: SceneAnim | null
}

export function restPose(): Pose {
  return {
    x: 0, y: 0, scale: 1, scale_x: 1, scale_y: 1, rotation: 0, skew_x: 0, skew_y: 0, opacity: 1, blur: 0, hue: 0,
    brightness: 1, saturation: 1, contrast: 1, wave: null, tile: false, spin3d: 0, path: null, cam: null, scene: null
  }
}

export function isRestPose(p: Pose): boolean {
  return (
    Math.abs(p.x) < 1e-3 && Math.abs(p.y) < 1e-3 && Math.abs(p.scale - 1) < 1e-4 && Math.abs(p.scale_x - 1) < 1e-4 &&
    Math.abs(p.scale_y - 1) < 1e-4 && Math.abs(p.rotation) < 1e-3 && Math.abs(p.skew_x) < 1e-3 && Math.abs(p.skew_y) < 1e-3 &&
    Math.abs(p.opacity - 1) < 1e-4 && p.blur < 0.05 && Math.abs(p.hue % 360) < 0.05 && Math.abs(p.brightness - 1) < 1e-3 &&
    Math.abs(p.saturation - 1) < 1e-3 && Math.abs(p.contrast - 1) < 1e-3 && !p.wave && Math.abs(p.spin3d) < 1e-5 &&
    !p.path && !p.cam && !p.scene
  )
}

/** Value of a keyframe track at time t (seconds). */
export function sampleTrack(keys: Keyframe[], t: number): number {
  const n = keys.length
  if (n === 1 || t <= keys[0].t) return keys[0].v
  const last = keys[n - 1]
  if (t >= last.t) return last.v
  let i = 0
  while (i < n - 2 && keys[i + 1].t <= t) i++
  const a = keys[i], b = keys[i + 1]
  const span = b.t - a.t
  if (span <= 1e-9) return b.v
  const k = easeFn(a.ease)(Math.min(1, Math.max(0, (t - a.t) / span)))
  return a.v + (b.v - a.v) * k
}

/** Channels that switch rather than blend: their value is the last key's at or before t. */
export const STEP_CHANNELS: ReadonlySet<string> = new Set(['scene:camera'])

/** A switching channel's value: the last key at or before t (the first key before it). */
export function stepTrack(keys: Keyframe[], t: number): number {
  let v = keys[0].v
  for (const k of keys) {
    if (k.t <= t + 1e-9) v = k.v
    else break
  }
  return v
}

export function propValue(m: LayerMotion, prop: PropId, t: number): number {
  if (m.drivers?.[prop]) return channelAt(m, prop, t)
  const keys = m.tracks[prop]
  if (keys && keys.length) return sampleTrack(keys, t)
  return m.base[prop] ?? propDef(prop).rest
}

// ── Drivers ───────────────────────────────────────────────────────────────
// A driven channel's value comes from its expression, which can read the
// channel's own keyed value ("value"), time, the beat and other channels.

interface DriverHost {
  doc(): DocMotion | null
  /** The value a 3D object or effect channel has without keyframes. */
  rest(m: LayerMotion, key: string): number | undefined
  /** A rig's bone ids by lower-case name. */
  bones?(m: LayerMotion, rig: string): Record<string, string> | null
}

let host: DriverHost = { doc: () => null, rest: () => undefined }

export function setDriverHost(h: DriverHost): void {
  host = h
}

function channelDef(key: string): { min: number; max: number; rest: number } | null {
  const ch = parseChannel(key)
  if (!ch) return null
  if (ch.kind === 'prop') return propDef(ch.prop)
  if (ch.kind === 'obj') return OBJ_DEFS[ch.prop]
  if (ch.kind === 'scene') return SCENE_DEFS[ch.prop]
  if (ch.kind === 'shape') return SHAPE_DEF
  if (ch.kind === 'geo') return GRAPH_DEF
  return null
}

/** A channel's value from its keyframes or resting value, ignoring any driver. */
export function rawChannel(m: LayerMotion, key: string, t: number): number {
  const keys = m.tracks[key]
  if (keys?.length) return STEP_CHANNELS.has(key) ? stepTrack(keys, t) : sampleTrack(keys, t)
  if (key in m.base) return m.base[key]
  return host.rest(m, key) ?? channelDef(key)?.rest ?? 0
}

/** Where t falls among the beats: whole beats so far plus the way into the next one. */
export function beatInfo(doc: DocMotion | null, t: number): { beat: number; bar: number; phase: number } {
  const beats = doc?.audio?.beats
  if (!beats?.length) return { beat: 0, bar: 0, phase: 0 }
  const per = Math.max(1, doc!.audio!.beatsPerBar ?? 4)
  let lo = 0, hi = beats.length - 1
  if (t < beats[0]) {
    const gap = beats.length > 1 ? beats[1] - beats[0] : 0.5
    const b = (t - beats[0]) / Math.max(1e-3, gap)
    return { beat: b, bar: b / per, phase: b - Math.floor(b) }
  }
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (beats[mid] <= t) lo = mid
    else hi = mid - 1
  }
  const next = beats[lo + 1] ?? beats[lo] + (beats.length > 1 ? beats[lo] - beats[lo - 1] : 0.5)
  const phase = Math.min(1, Math.max(0, (t - beats[lo]) / Math.max(1e-3, next - beats[lo])))
  const beat = lo + phase
  return { beat, bar: beat / per, phase }
}

let depth = 0

/** A channel's value at t, with its driver applied (`raw` saves sampling it again). */
export function channelAt(m: LayerMotion, key: string, t: number, raw?: number): number {
  const base = raw ?? rawChannel(m, key, t)
  const src = m.drivers?.[key]
  // Channels reading each other in a ring stop after a few steps.
  if (!src || depth > 6) return base
  let fn
  try {
    fn = compileExpr(src)
  } catch {
    return base
  }
  const doc = host.doc()
  const fps = doc?.fps ?? 30
  const b = beatInfo(doc, t)
  depth++
  try {
    const v = fn({
      t, frame: Math.round(t * fps), fps, duration: doc?.duration ?? 5, value: base,
      beat: b.beat, bar: b.bar, beat_phase: b.phase,
      ch: (k) => channelAt(m, k, t)
    })
    const d = channelDef(key)
    return d ? Math.min(d.max, Math.max(d.min, v)) : v
  } finally {
    depth--
  }
}

const TAU = Math.PI * 2

const DRIFT_VECTORS: Record<string, [number, number]> = {
  right: [1, 0], left: [-1, 0], up: [0, -1], down: [0, 1],
  'up-right': [1, -1], 'up-left': [-1, -1], 'down-right': [1, 1], 'down-left': [-1, 1]
}

/** One period of a waveform, u in [0, 1) → -1..1. */
export function waveform(kind: string, u: number): number {
  const f = u - Math.floor(u)
  switch (kind) {
    case 'triangle':
      return 1 - 4 * Math.abs(f - 0.5)
    case 'square':
      return f < 0.5 ? 1 : -1
    case 'saw':
      return 2 * f - 1
    case 'bounce':
      return Math.abs(Math.sin(Math.PI * f)) * 2 - 1
    default:
      return Math.sin(TAU * f)
  }
}

/** Smooth noise that repeats every whole unit of u (whole-number harmonics). */
export function loopNoise(u: number, c: number, seed: number): number {
  const s = seed * 12.9898
  const ph = (k: number): number => {
    const v = Math.sin(s + k * 78.233) * 43758.5453
    return (v - Math.floor(v)) * TAU
  }
  return (
    Math.sin(TAU * c * u + ph(1)) +
    0.6 * Math.sin(TAU * (2 * c + 1) * u + ph(2)) +
    0.35 * Math.sin(TAU * (3 * c + 2) * u + ph(3))
  ) / 1.95
}

/**
 * The layer's pose at time t. `w`/`h` are the canvas size (drift travels one
 * canvas width or height per lap so tiles line up).
 */
export function samplePose(m: LayerMotion, t: number, doc: DocMotion, w: number, h: number): Pose {
  const p = restPose()
  const pr = p as unknown as Record<string, number>
  for (const prop of PROP_IDS) pr[prop] = propValue(m, prop, t)
  p.tile = m.tile
  const dur = Math.max(1e-6, doc.duration)
  for (const e of m.effects) {
    if (!e.on) continue
    // Loop progress in [0, 1), shifted by the effect's phase.
    const u = t / dur + numParam(e, 'offset') / 100
    const c = Math.max(1, Math.round(numParam(e, 'cycles') || 1))
    switch (e.type) {
      case 'drift': {
        const [dx, dy] = DRIFT_VECTORS[String(effectParam(e, 'direction'))] ?? [-1, 0]
        const laps = c * (u - Math.floor(u))
        p.x += dx * laps * w
        p.y += dy * laps * h
        p.tile = true
        break
      }
      case 'wave': {
        const amp = numParam(e, 'amplitude')
        if (amp > 0) {
          p.wave = {
            amplitude: amp,
            wavelength: Math.max(4, numParam(e, 'wavelength')),
            phase: -TAU * c * u,
            axis: effectParam(e, 'axis') === 'vertical' ? 'vertical' : 'horizontal'
          }
        }
        break
      }
      case 'float':
        p.y -= numParam(e, 'distance') * Math.sin(TAU * c * u)
        break
      case 'sway':
        p.rotation += numParam(e, 'angle') * Math.sin(TAU * c * u)
        break
      case 'pulse':
        p.scale *= 1 + (numParam(e, 'amount') / 100) * (0.5 - 0.5 * Math.cos(TAU * c * u))
        break
      case 'spin':
        p.rotation += 360 * Math.round(numParam(e, 'turns')) * u
        break
      case 'hue':
        p.hue += 360 * Math.round(numParam(e, 'turns')) * u
        break
      case 'flicker': {
        // Sum of whole-number harmonics: irregular, but repeats every loop.
        const n = (Math.sin(TAU * 3 * c * u) + Math.sin(TAU * 7 * c * u + 1.3) + Math.sin(TAU * 13 * c * u + 2.1)) / 3
        const dip = Math.max(0, n) ** 1.5
        p.opacity *= 1 - Math.min(1, numParam(e, 'amount') / 100) * Math.min(1, dip * 1.6)
        break
      }
      case 'shake': {
        const a = numParam(e, 'amount')
        p.x += (a * (Math.sin(TAU * 17 * c * u) + Math.sin(TAU * 29 * c * u + 0.7))) / 2
        p.y += (a * (Math.sin(TAU * 23 * c * u + 1.1) + Math.sin(TAU * 31 * c * u + 2.3))) / 2
        break
      }
      case 'shimmer':
        p.brightness *= 1 + (numParam(e, 'amount') / 100) * Math.sin(TAU * c * u)
        break
      case 'turntable':
        p.spin3d += TAU * Math.round(numParam(e, 'turns')) * u
        break
      case 'wiggle': {
        const seed = numParam(e, 'seed')
        const a = numParam(e, 'amount'), r = numParam(e, 'rotation'), s = numParam(e, 'scale') / 100
        if (a) {
          p.x += a * loopNoise(u, c, seed + 1)
          p.y += a * loopNoise(u, c, seed + 2)
        }
        if (r) p.rotation += r * loopNoise(u, c, seed + 3)
        if (s) p.scale *= 1 + s * loopNoise(u, c, seed + 4)
        break
      }
      case 'orbit': {
        const turns = Math.round(numParam(e, 'turns')) || 1
        const a = TAU * turns * u
        p.x += numParam(e, 'radius_x') * Math.cos(a)
        p.y += numParam(e, 'radius_y') * Math.sin(a)
        break
      }
      case 'oscillate': {
        const prop = String(effectParam(e, 'property'))
        if (isPropId(prop)) pr[prop] += numParam(e, 'amplitude') * waveform(String(effectParam(e, 'waveform')), c * u)
        break
      }
    }
  }
  if (m.path) {
    const pt = pointOnPath(m.path.d, pathProgress(m.path, t, dur))
    if (pt) {
      p.path = { x: pt.x, y: pt.y }
      if (m.path.orient) p.rotation += pt.angle
    }
  }
  p.opacity = Math.max(0, Math.min(1, p.opacity))
  p.scale = Math.max(0, p.scale)
  p.blur = Math.max(0, p.blur)
  p.brightness = Math.max(0, p.brightness)
  p.saturation = Math.max(0, p.saturation)
  p.contrast = Math.max(0, p.contrast)
  return p
}

/** Animated 3D values of a layer at time t, or null when nothing 3D is animated. */
/** Smooth 0 to 1 fade. */
const fade01 = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x))

/**
 * Mixes a layer's strips into bone values at time t: each strip's clip time,
 * its fades and influence, replace or add. Starts from `objects`.
 */
export function mixStrips(m: LayerMotion, t: number, doc: DocMotion, objects: Record<string, ObjAnim>): boolean {
  if (!m.strips?.length || !doc.actions?.length) return false
  let any = false
  for (const s of m.strips) {
    if (s.muted) continue
    const a = doc.actions.find((x) => x.id === s.action)
    if (!a) continue
    const len = stripLength(s, a)
    const local = t - s.start
    if (local < 0 || local > len + 1e-9) continue
    const bones = host.bones?.(m, s.rig)
    if (!bones) continue
    let tau = 0
    if (a.kind !== 'pose' && a.length > 0) {
      const raw = local * Math.max(0.01, s.speed ?? 1)
      // The last moment of the last repeat is the clip's end, not its start.
      tau = local >= len - 1e-9 ? a.length : raw % a.length
    }
    const w =
      Math.max(0, Math.min(1, s.influence ?? 1)) *
      (s.blendIn && s.blendIn > 0 ? fade01(local / s.blendIn) : 1) *
      (s.blendOut && s.blendOut > 0 ? fade01((len - local) / s.blendOut) : 1)
    if (w <= 1e-6) continue
    for (const [key, keys] of Object.entries(a.channels)) {
      if (!keys?.length) continue
      const ch = actionChannel(key)
      const id = ch && bones[ch.bone.toLowerCase()]
      if (!ch || !id) continue
      const v = sampleTrack(keys, tau)
      const o = (objects[id] ??= {})
      const rest = ch.prop === 'scale' ? 1 : 0
      const cur = o[ch.prop] ?? host.rest(m, objKey(id, ch.prop)) ?? rest
      o[ch.prop] = s.mode === 'add' ? (ch.prop === 'scale' ? cur * (1 + (v - 1) * w) : cur + v * w) : cur + (v - cur) * w
      any = true
    }
  }
  return any
}

type GraphChannel = Extract<Channel, { kind: 'geo' }>
function setGraphValue(anim: SceneAnim, ch: GraphChannel, v: number): void {
  const step = ((anim.graphs ??= {})[ch.step] ??= {})
  if (ch.part === undefined) {
    step[ch.input] = v
    return
  }
  const parts = Array.isArray(step[ch.input]) ? (step[ch.input] as (number | undefined)[]) : []
  parts[ch.part] = v
  step[ch.input] = parts
}
function graphValue(anim: SceneAnim, ch: GraphChannel): number | undefined {
  const v = anim.graphs?.[ch.step]?.[ch.input]
  return Array.isArray(v) ? v[ch.part ?? 0] : v
}

export function sampleScene(m: LayerMotion, t: number, doc: DocMotion): SceneAnim | null {
  let out: SceneAnim | null = null
  const get = (): SceneAnim => (out ??= { objects: {}, values: {} })
  // Strips first: the layer's own keyframes and drivers go on top of them.
  if (m.strips?.length) {
    const objects: Record<string, ObjAnim> = {}
    if (mixStrips(m, t, doc, objects)) get().objects = objects
  }
  for (const [key, keys] of Object.entries(m.tracks)) {
    if (!keys?.length) continue
    if (key.startsWith('obj:')) {
      const ch = parseChannel(key)
      if (ch?.kind !== 'obj') continue
      const o = (get().objects[ch.id] ??= {})
      o[ch.prop] = sampleTrack(keys, t)
    } else if (key.startsWith('scene:')) {
      const ch = parseChannel(key)
      if (ch?.kind === 'scene') get().values[ch.prop] = STEP_CHANNELS.has(key) ? stepTrack(keys, t) : sampleTrack(keys, t)
    } else if (key.startsWith('shape:')) {
      const ch = parseChannel(key)
      if (ch?.kind === 'shape') ((get().shapes ??= {})[ch.id] ??= {})[ch.key] = sampleTrack(keys, t)
    } else if (key.startsWith('geo:')) {
      const ch = parseChannel(key)
      if (ch?.kind === 'geo') setGraphValue(get(), ch, sampleTrack(keys, t))
    }
  }
  for (const key of Object.keys(m.drivers ?? {})) {
    const ch = parseChannel(key)
    if (ch?.kind === 'obj') {
      const o = (get().objects[ch.id] ??= {})
      o[ch.prop] = channelAt(m, key, t, o[ch.prop])
    } else if (ch?.kind === 'scene') get().values[ch.prop] = channelAt(m, key, t, get().values[ch.prop])
    else if (ch?.kind === 'shape') {
      const w = ((get().shapes ??= {})[ch.id] ??= {})
      w[ch.key] = channelAt(m, key, t, w[ch.key])
    } else if (ch?.kind === 'geo') setGraphValue(get(), ch, channelAt(m, key, t, graphValue(get(), ch)))
  }
  for (const [id, path] of Object.entries(m.objPaths ?? {})) {
    const pt = pointOnPath(path.d, pathProgress(path, t, Math.max(1e-6, doc.duration)))
    if (!pt) continue
    const o = (get().objects[id] ??= {})
    o.x = pt.x
    o.y = pt.y
    if (path.orient) o.rotation_z = (o.rotation_z ?? 0) + pt.angle
  }
  return out
}

/** The document camera at time t (before parallax), or null when it doesn't move. */
export function sampleCamera(doc: DocMotion, t: number): CamPose | null {
  const c = doc.camera
  if (!c) return null
  const v = (k: CamProp): number => {
    const keys = c[k]
    return keys?.length ? sampleTrack(keys, t) : CAM_DEFS[k].rest
  }
  const cam = { x: v('x'), y: v('y'), zoom: Math.max(0.01, v('zoom')), rotation: v('rotation') }
  if (Math.abs(cam.x) < 1e-3 && Math.abs(cam.y) < 1e-3 && Math.abs(cam.zoom - 1) < 1e-4 && Math.abs(cam.rotation) < 1e-3) return null
  return cam
}

/** Every keyframe time of a set of tracks, deduplicated and sorted. */
export function trackTimes(tracks: Tracks | undefined): number[] {
  const all = Object.values(tracks ?? {}).flatMap((k) => k?.map((key) => key.t) ?? [])
  return [...new Set(all.map((t) => +t.toFixed(4)))].sort((a, b) => a - b)
}

/** Times (seconds) of every keyframe of a layer, deduplicated and sorted. */
export function keyTimes(m: LayerMotion | null | undefined): number[] {
  return m ? trackTimes(m.tracks) : []
}

export function newKeyframe(id: string, t: number, v: number, ease: EaseId = DEFAULT_EASE): Keyframe {
  return { id, t, v, ease }
}
