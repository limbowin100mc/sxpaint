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

import { DEFAULT_EASE, easeFn, type EaseId } from './easing'
import { pointOnPath } from './path'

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
export const SCENE_PROPS = ['light_direction', 'light_intensity', 'camera_yaw', 'camera_pitch', 'camera_zoom'] as const
export type SceneProp = (typeof SCENE_PROPS)[number]

export const SCENE_DEFS: Record<SceneProp, Omit<ChannelDef, 'id'>> = {
  light_direction: { label: 'Light direction', unit: '°', rest: 315, min: -36000, max: 36000, step: 1, display: 1 },
  light_intensity: { label: 'Light intensity', unit: '%', rest: 1, min: 0, max: 2, step: 0.01, display: 100 },
  camera_yaw: { label: 'Camera orbit', unit: '°', rest: 0, min: -36000, max: 36000, step: 1, display: 1 },
  camera_pitch: { label: 'Camera height', unit: '°', rest: 0, min: -85, max: 85, step: 1, display: 1 },
  camera_zoom: { label: 'Camera zoom', unit: '%', rest: 1, min: 0.1, max: 10, step: 0.01, display: 100 }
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
export const sceneKey = (p: SceneProp): string => `scene:${p}`
export const fxKey = (id: string, param: string): string => `fx:${id}:${param}`

export type Channel =
  | { kind: 'prop'; prop: PropId }
  | { kind: 'obj'; id: string; prop: ObjProp }
  | { kind: 'scene'; prop: SceneProp }
  | { kind: 'fx'; id: string; param: string }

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
  return out
}

/** True when the motion changes nothing at any time. */
export function isEmptyMotion(m: LayerMotion | null | undefined): boolean {
  if (!m) return true
  const keyed = Object.values(m.tracks).some((k) => k && k.length > 0)
  const based = Object.entries(m.base).some(([k, v]) => v !== undefined && isPropId(k) && v !== propDef(k).rest)
  const pathed = !!m.path || (!!m.objPaths && Object.keys(m.objPaths).length > 0)
  const shaped = !!m.pivot || (m.parallax !== undefined && m.parallax !== 1)
  return !keyed && !based && !pathed && !shaped && !m.effects.some((e) => e.on)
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

export function propValue(m: LayerMotion, prop: PropId, t: number): number {
  const keys = m.tracks[prop]
  if (keys && keys.length) return sampleTrack(keys, t)
  return m.base[prop] ?? propDef(prop).rest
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
export function sampleScene(m: LayerMotion, t: number, doc: DocMotion): SceneAnim | null {
  let out: SceneAnim | null = null
  const get = (): SceneAnim => (out ??= { objects: {}, values: {} })
  for (const [key, keys] of Object.entries(m.tracks)) {
    if (!keys?.length) continue
    if (key.startsWith('obj:')) {
      const ch = parseChannel(key)
      if (ch?.kind !== 'obj') continue
      const o = (get().objects[ch.id] ??= {})
      o[ch.prop] = sampleTrack(keys, t)
    } else if (key.startsWith('scene:')) {
      const ch = parseChannel(key)
      if (ch?.kind === 'scene') get().values[ch.prop] = sampleTrack(keys, t)
    }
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
