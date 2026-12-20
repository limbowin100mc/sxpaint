// One-click animations that write keyframes, like Figma Motion's animation
// styles. "In" presets start at the playhead and end where the layer is now;
// "Out" presets end at the playhead; "Emphasis" presets return to rest.

import type { Rect } from '../engine/geom'
import type { Layer } from '../engine/layer'
import type { EaseId } from './easing'
import type { PropId } from './model'

export interface PresetContext {
  /** Painted area of the layer, in canvas pixels. */
  bounds: Rect
  width: number
  height: number
  /** Current value of a property where the animation lands (or starts, for "out"). */
  value(prop: PropId): number
  layer?: Layer
}

export interface PresetKey {
  /** Position within the preset, 0 to 1. */
  at: number
  v: number
  ease?: EaseId
}

export interface PresetTrack {
  prop?: PropId
  /** Any channel key, in place of prop. */
  channel?: string
  keys: PresetKey[]
}

export interface Preset {
  id: string
  label: string
  group: 'in' | 'out' | 'emphasis'
  /** Seconds. */
  duration: number
  tracks(c: PresetContext): PresetTrack[]
}

const GAP = 24

const offLeft = (c: PresetContext): number => -(c.bounds.x + c.bounds.w + GAP)
const offRight = (c: PresetContext): number => c.width - c.bounds.x + GAP
const offTop = (c: PresetContext): number => -(c.bounds.y + c.bounds.h + GAP)
const offBottom = (c: PresetContext): number => c.height - c.bounds.y + GAP

function enter(prop: PropId, from: (c: PresetContext) => number, ease: EaseId, relative = true): (c: PresetContext) => PresetTrack {
  return (c) => {
    const end = c.value(prop)
    return { prop, keys: [{ at: 0, v: relative ? end + from(c) : from(c), ease }, { at: 1, v: end }] }
  }
}

function leave(prop: PropId, to: (c: PresetContext) => number, ease: EaseId, relative = true): (c: PresetContext) => PresetTrack {
  return (c) => {
    const start = c.value(prop)
    return { prop, keys: [{ at: 0, v: start, ease }, { at: 1, v: relative ? start + to(c) : to(c) }] }
  }
}

const fadeIn = (until = 1): ((c: PresetContext) => PresetTrack) => (c) => ({
  prop: 'opacity',
  keys: [{ at: 0, v: 0, ease: 'ease-out' }, { at: until, v: c.value('opacity') }]
})

const fadeOut = (from = 0): ((c: PresetContext) => PresetTrack) => (c) => ({
  prop: 'opacity',
  keys: [{ at: from, v: c.value('opacity'), ease: 'ease-in' }, { at: 1, v: 0 }]
})

/** Keys around the current value: offsets (or factors with `mul`) at evenly spaced times. */
function around(prop: PropId, offsets: number[], ease: EaseId = 'ease-in-out', mul = false): (c: PresetContext) => PresetTrack {
  return (c) => {
    const v = c.value(prop)
    return { prop, keys: offsets.map((d, i, a) => ({ at: i / (a.length - 1), v: mul ? v * d : v + d, ease })) }
  }
}

export const PRESETS: Preset[] = [
  // Entrances
  { id: 'fade-in', label: 'Fade in', group: 'in', duration: 0.6, tracks: (c) => [fadeIn()(c)] },
  { id: 'slide-in-left', label: 'Slide in from left', group: 'in', duration: 0.8, tracks: (c) => [enter('x', offLeft, 'ease-out')(c)] },
  { id: 'slide-in-right', label: 'Slide in from right', group: 'in', duration: 0.8, tracks: (c) => [enter('x', offRight, 'ease-out')(c)] },
  { id: 'slide-in-top', label: 'Slide in from top', group: 'in', duration: 0.8, tracks: (c) => [enter('y', offTop, 'ease-out')(c)] },
  { id: 'slide-in-bottom', label: 'Slide in from bottom', group: 'in', duration: 0.8, tracks: (c) => [enter('y', offBottom, 'ease-out')(c)] },
  {
    id: 'pop-in', label: 'Pop in', group: 'in', duration: 0.5,
    tracks: (c) => [enter('scale', () => 0, 'ease-out-back', false)(c), fadeIn(0.4)(c)]
  },
  { id: 'drop-in', label: 'Drop in', group: 'in', duration: 1.1, tracks: (c) => [enter('y', offTop, 'spring-bouncy')(c)] },
  {
    id: 'rise', label: 'Rise', group: 'in', duration: 0.7,
    tracks: (c) => [enter('y', () => 48, 'ease-out')(c), fadeIn()(c)]
  },
  {
    id: 'spin-in', label: 'Spin in', group: 'in', duration: 0.8,
    tracks: (c) => [
      enter('rotation', () => -180, 'ease-out')(c),
      enter('scale', (cc) => cc.value('scale') * 0.2, 'ease-out', false)(c),
      fadeIn(0.5)(c)
    ]
  },
  {
    id: 'blur-in', label: 'Blur in', group: 'in', duration: 0.7,
    tracks: (c) => [enter('blur', () => 24, 'ease-out')(c), fadeIn()(c)]
  },
  {
    id: 'zoom-in', label: 'Zoom in', group: 'in', duration: 0.7,
    tracks: (c) => [enter('scale', (cc) => cc.value('scale') * 1.8, 'ease-out-expo', false)(c), enter('blur', () => 10, 'ease-out')(c), fadeIn(0.6)(c)]
  },
  {
    id: 'elastic-in', label: 'Elastic pop', group: 'in', duration: 1,
    tracks: (c) => [enter('scale', () => 0, 'elastic-out', false)(c), fadeIn(0.25)(c)]
  },
  {
    id: 'flip-in', label: 'Flip in', group: 'in', duration: 0.7,
    tracks: (c) => [enter('scale_x', () => 0, 'ease-out-back', false)(c), fadeIn(0.3)(c)]
  },
  {
    id: 'unfold', label: 'Unfold', group: 'in', duration: 0.6,
    tracks: (c) => [enter('scale_y', () => 0, 'ease-out-expo', false)(c)]
  },
  {
    id: 'swing-in', label: 'Swing in', group: 'in', duration: 1,
    tracks: (c) => [enter('rotation', () => -35, 'spring-bouncy')(c), fadeIn(0.3)(c)]
  },
  {
    id: 'skew-in', label: 'Speed in', group: 'in', duration: 0.7,
    tracks: (c) => [enter('x', offLeft, 'ease-out-expo')(c), {
      prop: 'skew_x',
      keys: [{ at: 0, v: c.value('skew_x') - 30, ease: 'ease-out' }, { at: 0.75, v: c.value('skew_x') + 6, ease: 'ease-in-out' }, { at: 1, v: c.value('skew_x') }]
    }]
  },
  {
    id: 'stretch-in', label: 'Squash and stretch', group: 'in', duration: 0.9,
    tracks: (c) => [
      enter('y', offTop, 'ease-in')(c),
      { prop: 'scale_y', keys: [[0, 1.25], [0.55, 1.25], [0.68, 0.7], [0.84, 1.08], [1, 1]].map(([at, k]) => ({ at, v: c.value('scale_y') * k, ease: 'ease-in-out' as EaseId })) },
      { prop: 'scale_x', keys: [[0, 0.85], [0.55, 0.85], [0.68, 1.25], [0.84, 0.95], [1, 1]].map(([at, k]) => ({ at, v: c.value('scale_x') * k, ease: 'ease-in-out' as EaseId })) }
    ]
  },

  // Exits
  { id: 'fade-out', label: 'Fade out', group: 'out', duration: 0.6, tracks: (c) => [fadeOut()(c)] },
  { id: 'slide-out-left', label: 'Slide out to left', group: 'out', duration: 0.8, tracks: (c) => [leave('x', offLeft, 'ease-in')(c)] },
  { id: 'slide-out-right', label: 'Slide out to right', group: 'out', duration: 0.8, tracks: (c) => [leave('x', offRight, 'ease-in')(c)] },
  { id: 'slide-out-top', label: 'Slide out to top', group: 'out', duration: 0.8, tracks: (c) => [leave('y', offTop, 'ease-in-expo')(c)] },
  { id: 'fall', label: 'Fall away', group: 'out', duration: 0.8, tracks: (c) => [leave('y', offBottom, 'ease-in-back')(c)] },
  {
    id: 'pop-out', label: 'Pop out', group: 'out', duration: 0.45,
    tracks: (c) => [leave('scale', () => 0, 'ease-in-back', false)(c), fadeOut(0.6)(c)]
  },
  {
    id: 'blur-out', label: 'Blur out', group: 'out', duration: 0.7,
    tracks: (c) => [leave('blur', () => 24, 'ease-in')(c), fadeOut()(c)]
  },
  {
    id: 'zoom-out', label: 'Zoom out', group: 'out', duration: 0.6,
    tracks: (c) => [leave('scale', (cc) => cc.value('scale') * 1.8, 'ease-in-expo', false)(c), fadeOut(0.3)(c)]
  },
  {
    id: 'flip-out', label: 'Flip out', group: 'out', duration: 0.5,
    tracks: (c) => [leave('scale_x', () => 0, 'ease-in-back', false)(c), fadeOut(0.7)(c)]
  },
  {
    id: 'fold', label: 'Fold away', group: 'out', duration: 0.5,
    tracks: (c) => [leave('scale_y', () => 0, 'ease-in-expo', false)(c)]
  },

  // Emphasis (returns to where it started)
  {
    id: 'bounce', label: 'Bounce', group: 'emphasis', duration: 0.8,
    tracks: (c) => {
      const y = c.value('y')
      return [{ prop: 'y', keys: [{ at: 0, v: y, ease: 'ease-out' }, { at: 0.4, v: y - 40, ease: 'ease-in' }, { at: 0.7, v: y, ease: 'ease-out' }, { at: 0.85, v: y - 10, ease: 'ease-in' }, { at: 1, v: y }] }]
    }
  },
  { id: 'wiggle', label: 'Wiggle', group: 'emphasis', duration: 0.7, tracks: (c) => [around('rotation', [0, -9, 8, -6, 4, 0])(c)] },
  { id: 'heartbeat', label: 'Heartbeat', group: 'emphasis', duration: 0.9, tracks: (c) => {
    const s = c.value('scale')
    return [{ prop: 'scale', keys: [[0, 1], [0.15, 1.16], [0.3, 1], [0.45, 1.1], [0.7, 1]].map(([at, k]) => ({ at, v: s * k, ease: 'ease-in-out' as EaseId })) }]
  } },
  { id: 'jello', label: 'Jello', group: 'emphasis', duration: 0.9, tracks: (c) => [around('skew_x', [0, -12.5, 6.25, -3.1, 1.6, -0.8, 0])(c), around('skew_y', [0, -12.5, 6.25, -3.1, 1.6, -0.8, 0])(c)] },
  {
    id: 'rubber-band', label: 'Rubber band', group: 'emphasis', duration: 0.9,
    tracks: (c) => [around('scale_x', [1, 1.25, 0.75, 1.15, 0.95, 1.05, 1], 'ease-in-out', true)(c), around('scale_y', [1, 0.75, 1.25, 0.85, 1.05, 0.95, 1], 'ease-in-out', true)(c)]
  },
  {
    id: 'tada', label: 'Tada', group: 'emphasis', duration: 1,
    tracks: (c) => [around('scale', [1, 0.9, 1.1, 1.1, 1.1, 1.1, 1], 'ease-in-out', true)(c), around('rotation', [0, -3, 3, -3, 3, -3, 0])(c)]
  },
  { id: 'flash', label: 'Flash', group: 'emphasis', duration: 0.8, tracks: (c) => [around('opacity', [1, 0, 1, 0, 1], 'ease-in-out', true)(c)] },
  { id: 'shake-x', label: 'Head shake', group: 'emphasis', duration: 0.8, tracks: (c) => [around('x', [0, -10, 8, -6, 4, -2, 0])(c)] },
  { id: 'glow-pulse', label: 'Glow pulse', group: 'emphasis', duration: 0.8, tracks: (c) => [around('brightness', [1, 1.7, 1], 'ease-in-out', true)(c), around('saturation', [1, 1.4, 1], 'ease-in-out', true)(c)] }
]

export const presetById = (id: string): Preset | undefined => PRESETS.find((p) => p.id === id)
