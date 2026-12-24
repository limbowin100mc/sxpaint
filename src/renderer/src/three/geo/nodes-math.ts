// Numbers, vectors, turns, colours, patterns and choices.

import { Matrix4, Quaternion, Vector3 } from 'three'
import { WIDTH, type NumKind } from './data'
import { define, run, type Arg, type FieldFn, type NumVal, type Raw } from './eval'
import { ANY_KINDS, choose, col, dataKind, int, num, rot, tick, typed, vec, yes } from './kit'
import { fbm3, hash4, random, voronoi3 } from './noise'
import type { Kind, Values } from './graph'

const RAD = Math.PI / 180
const M = 'Maths', V = 'Vectors and turns', P = 'Patterns', L = 'Choices'
const at = (a: Arg, i: number, k = 0): number => a.d[i * a.s + k]
const isNot = (v: Values, k: string, ...x: string[]): boolean => !x.includes(String(v[k]))

// ── Plain numbers ──

const OPS: Record<string, [string, number, (a: number, b: number, c: number) => number]> = {
  add: ['Add', 2, (a, b) => a + b], subtract: ['Subtract', 2, (a, b) => a - b], multiply: ['Multiply', 2, (a, b) => a * b],
  divide: ['Divide', 2, (a, b) => (b ? a / b : 0)], multiply_add: ['Multiply, then add', 3, (a, b, c) => a * b + c],
  power: ['Power', 2, (a, b) => { const p = Math.pow(a, b); return Number.isFinite(p) ? p : 0 }], log: ['Logarithm', 2, (a, b) => (a > 0 && b > 0 && b !== 1 ? Math.log(a) / Math.log(b) : 0)],
  sqrt: ['Square root', 1, (a) => Math.sqrt(Math.max(0, a))], abs: ['Without sign', 1, Math.abs], exp: ['e to the power', 1, (a) => Math.min(3e38, Math.exp(a))],
  min: ['Smaller of the two', 2, Math.min], max: ['Larger of the two', 2, Math.max], less: ['Less than', 2, (a, b) => +(a < b)], greater: ['Greater than', 2, (a, b) => +(a > b)],
  sign: ['Sign', 1, Math.sign], round: ['Round', 1, Math.round], floor: ['Round down', 1, Math.floor], ceil: ['Round up', 1, Math.ceil], trunc: ['Cut decimals', 1, Math.trunc],
  fract: ['Only decimals', 1, (a) => a - Math.floor(a)], modulo: ['Remainder', 2, (a, b) => (b ? a - b * Math.floor(a / b) : 0)],
  snap: ['Snap to steps', 2, (a, b) => (b ? Math.floor(a / b) * b : a)], wrap: ['Wrap between', 3, (a, hi, lo) => (hi !== lo ? a - (hi - lo) * Math.floor((a - lo) / (hi - lo)) : lo)],
  pingpong: ['Back and forth', 2, (a, b) => { if (!b) return 0; const t = a / (2 * b), x = (t - Math.floor(t)) * 2 * b; return x > b ? 2 * b - x : x }],
  smooth_min: ['Smooth smaller', 3, (a, b, c) => { if (!c) return Math.min(a, b); const h = Math.max(c - Math.abs(a - b), 0) / c; return Math.min(a, b) - (h * h * h * c) / 6 }],
  smooth_max: ['Smooth larger', 3, (a, b, c) => { if (!c) return Math.max(a, b); const h = Math.max(c - Math.abs(a - b), 0) / c; return Math.max(a, b) + (h * h * h * c) / 6 }],
  sin: ['Sine (degrees)', 1, (a) => Math.sin(a * RAD)], cos: ['Cosine (degrees)', 1, (a) => Math.cos(a * RAD)], tan: ['Tangent (degrees)', 1, (a) => Math.tan(a * RAD)],
  asin: ['Arcsine, in degrees', 1, (a) => Math.asin(Math.max(-1, Math.min(1, a))) / RAD], acos: ['Arccosine, in degrees', 1, (a) => Math.acos(Math.max(-1, Math.min(1, a))) / RAD],
  atan2: ['Angle of b along, a up, in degrees', 2, (a, b) => Math.atan2(a, b) / RAD]
}
const optionsOf = (o: Record<string, [string, ...unknown[]]>): [string, string][] => Object.entries(o).map(([k, v]) => [k, v[0]])

define({
  type: 'math', label: 'Maths', group: M, note: 'Adds, multiplies, rounds, waves: one sum on up to three numbers. Angles are in degrees.',
  params: [choose('op', 'Sum', 'add', optionsOf(OPS)), tick('clamp', 'Keep within 0 to 1')],
  inputs: [num('a', 'A', 0), num('b', 'B', 0, { when: (v) => OPS[String(v.op)][1] > 1 }), num('c', 'C', 0, { when: (v) => OPS[String(v.op)][1] > 2 })],
  outputs: [num('value', 'Value')],
  run: (c) => {
    const [, n, fn] = OPS[c.p('op')], lim = c.p<boolean>('clamp')
    return { value: c.each('float', ['a', 'b', 'c'].slice(0, n), ([a, b, d], len, out) => {
      for (let i = 0; i < len; i++) {
        const x = fn(at(a, i), b ? at(b, i) : 0, d ? at(d, i) : 0)
        out[i] = lim ? Math.max(0, Math.min(1, x)) : x
      }
    }) }
  }
})

const gcd = (a: number, b: number): number => { a = Math.abs(a); b = Math.abs(b); while (b) [a, b] = [b, a % b]; return a }
const INTS: Record<string, [string, number, (a: number, b: number) => number]> = {
  add: ['Add', 2, (a, b) => a + b], subtract: ['Subtract', 2, (a, b) => a - b], multiply: ['Multiply', 2, (a, b) => a * b],
  divide: ['Divide, cut decimals', 2, (a, b) => (b ? Math.trunc(a / b) : 0)], divide_floor: ['Divide, round down', 2, (a, b) => (b ? Math.floor(a / b) : 0)], modulo: ['Remainder', 2, (a, b) => (b ? a - b * Math.floor(a / b) : 0)],
  min: ['Smaller of the two', 2, Math.min], max: ['Larger of the two', 2, Math.max], abs: ['Without sign', 1, Math.abs], negate: ['Other sign', 1, (a) => -a],
  gcd: ['Largest shared divisor', 2, gcd], lcm: ['Smallest shared multiple', 2, (a, b) => (a && b ? Math.abs(a * b) / gcd(a, b) : 0)]
}
define({
  type: 'integer_math', label: 'Whole-number maths', group: M, note: 'Sums on whole numbers, with exact remainders.',
  params: [choose('op', 'Sum', 'add', optionsOf(INTS))],
  inputs: [int('a', 'A'), int('b', 'B', 0, { when: (v) => INTS[String(v.op)][1] > 1 })], outputs: [int('value', 'Value')],
  run: (c) => {
    const [, n, fn] = INTS[c.p('op')]
    return { value: c.each('int', ['a', 'b'].slice(0, n), ([a, b], len, out) => { for (let i = 0; i < len; i++) out[i] = fn(at(a, i), b ? at(b, i) : 0) }) }
  }
})

const BOOLS: Record<string, [string, number, (a: boolean, b: boolean) => boolean]> = {
  and: ['Both', 2, (a, b) => a && b], or: ['Either', 2, (a, b) => a || b], not: ['Not', 1, (a) => !a], xor: ['Only one', 2, (a, b) => a !== b],
  equal: ['The same', 2, (a, b) => a === b], and_not: ['A but not B', 2, (a, b) => a && !b], nand: ['Not both', 2, (a, b) => !(a && b)], nor: ['Neither', 2, (a, b) => !(a || b)]
}
define({
  type: 'boolean_math', label: 'Yes/no logic', group: M, note: 'Combines two selections: both, either, one but not the other.',
  params: [choose('op', 'Rule', 'and', optionsOf(BOOLS))],
  inputs: [yes('a', 'A'), yes('b', 'B', false, { when: (v) => BOOLS[String(v.op)][1] > 1 })], outputs: [yes('value', 'Value')],
  run: (c) => {
    const [, n, fn] = BOOLS[c.p('op')]
    return { value: c.each('bool', ['a', 'b'].slice(0, n), ([a, b], len, out) => { for (let i = 0; i < len; i++) out[i] = +fn(at(a, i) > 0, b ? at(b, i) > 0 : false) }) }
  }
})

const COMPARE: [string, string][] = [['greater', 'Greater than'], ['greater_equal', 'Greater or equal'], ['less', 'Less than'], ['less_equal', 'Less or equal'], ['equal', 'Equal'], ['not_equal', 'Not equal']]
define({
  type: 'compare', label: 'Compare', group: M, note: 'Yes where A is greater than, less than or equal to B. Vectors compare by length, or all three for equal.',
  params: [dataKind('float', [['float', 'Number'], ['int', 'Whole number'], ['vector', 'Vector'], ['color', 'Colour'], ['string', 'Text']]), choose('op', 'Test', 'greater', COMPARE)],
  inputs: [typed('a', 'A'), typed('b', 'B'), num('epsilon', 'Within', 0.001, { min: 0, when: (v) => !isNot(v, 'op', 'equal', 'not_equal') && isNot(v, 'data', 'int', 'string') })], outputs: [yes('value', 'Value')],
  run: (c) => {
    const op = c.p('op'), data = c.p('data'), eq = op === 'equal' || op === 'not_equal'
    const test = (x: number, y: number): boolean => (op === 'greater' ? x > y : op === 'greater_equal' ? x >= y : op === 'less' ? x < y : x <= y)
    if (data === 'string') {
      const a = c.str('a'), b = c.str('b')
      return { value: eq ? (a === b) === (op === 'equal') : test(a < b ? -1 : a > b ? 1 : 0, 0) }
    }
    const w = WIDTH[data as NumKind]
    return { value: c.each('bool', eq && data !== 'int' ? ['a', 'b', 'epsilon'] : ['a', 'b'], ([a, b, e], len, out) => {
      for (let i = 0; i < len; i++) {
        if (eq) {
          let same = true
          for (let k = 0; k < w; k++) if (Math.abs(at(a, i, k) - at(b, i, k)) > (e ? at(e, i) : 0)) same = false
          out[i] = +(same === (op === 'equal'))
        } else out[i] = +(w === 1 ? test(at(a, i), at(b, i)) : test(Math.hypot(at(a, i), at(a, i, 1), at(a, i, 2)), Math.hypot(at(b, i), at(b, i, 1), at(b, i, 2))))
      }
    }) }
  }
})

define({
  type: 'clamp', label: 'Keep between', group: M, note: 'Holds a number between a smallest and a largest.', params: [],
  inputs: [num('value', 'Value', 1), num('min', 'Smallest', 0), num('max', 'Largest', 1)], outputs: [num('value', 'Value')],
  run: (c) => ({ value: c.each('float', ['value', 'min', 'max'], ([v, a, b], n, out) => { for (let i = 0; i < n; i++) out[i] = Math.max(Math.min(at(a, i), at(b, i)), Math.min(Math.max(at(a, i), at(b, i)), at(v, i))) }) })
})

const EASE: Record<string, (t: number) => number> = { linear: (t) => t, smooth: (t) => t * t * (3 - 2 * t), smoother: (t) => t * t * t * (t * (t * 6 - 15) + 10) }
define({
  type: 'map_range', label: 'Map range', group: M, note: 'Takes a number from one range to another: 0–100 px in, a size of 0.5–2 out.',
  params: [dataKind('float', [['float', 'Number'], ['vector', 'Vector']]), choose('ease', 'Shape', 'linear', [['linear', 'Straight'], ['stepped', 'Steps'], ['smooth', 'Smooth'], ['smoother', 'Smoother']]), tick('clamp', 'Stay within', true)],
  inputs: [
    typed('value', 'Value', { implicit: undefined }), typed('from_min', 'From'), typed('from_max', 'to', { def: 1 }), typed('to_min', 'Becomes'), typed('to_max', 'to ', { def: 1 }),
    num('steps', 'Steps', 4, { min: 1, when: (v) => v.ease === 'stepped' })
  ],
  outputs: [typed('value', 'Value')],
  run: (c) => {
    const data = c.p('data') as NumKind, w = WIDTH[data], ease = c.p('ease'), lim = c.p<boolean>('clamp')
    return { value: c.each(data, ['value', 'from_min', 'from_max', 'to_min', 'to_max', ...(ease === 'stepped' ? ['steps'] : [])], ([v, a, b, x, y, s], n, out) => {
      for (let i = 0; i < n; i++) for (let k = 0; k < w; k++) {
        const span = at(b, i, k) - at(a, i, k)
        let t = span ? (at(v, i, k) - at(a, i, k)) / span : 0
        if (lim || EASE[ease] !== EASE.linear) t = Math.max(0, Math.min(1, t))
        t = s ? (at(s, i) > 0 ? Math.floor(t * (at(s, i) + 1)) / at(s, i) : 0) : EASE[ease](t)
        if (lim) t = Math.max(0, Math.min(1, t))
        out[i * w + k] = at(x, i, k) + (at(y, i, k) - at(x, i, k)) * t
      }
    }) }
  }
})

/** How A and B of a colour mix. */
const BLEND: Record<string, [string, (a: number, b: number) => number]> = {
  mix: ['Mix', (_, b) => b], multiply: ['Multiply', (a, b) => a * b], screen: ['Screen', (a, b) => 1 - (1 - a) * (1 - b)], add: ['Add', (a, b) => a + b], subtract: ['Subtract', (a, b) => a - b],
  overlay: ['Overlay', (a, b) => (a < 0.5 ? 2 * a * b : 1 - 2 * (1 - a) * (1 - b))], darken: ['Darken', Math.min], lighten: ['Lighten', Math.max], difference: ['Difference', (a, b) => Math.abs(a - b)]
}
const slerp = (a: Arg, b: Arg, i: number, t: number, out: Float32Array): void => {
  new Quaternion(at(a, i), at(a, i, 1), at(a, i, 2), at(a, i, 3)).slerp(new Quaternion(at(b, i), at(b, i, 1), at(b, i, 2), at(b, i, 3)), t).toArray(out as unknown as number[], i * 4)
}
define({
  type: 'mix', label: 'Mix', group: M, note: 'Blends from A (0) to B (1): numbers, vectors, colours or turns.',
  params: [dataKind('float', [['float', 'Number'], ['vector', 'Vector'], ['color', 'Colour'], ['rotation', 'Turn']]), choose('blend', 'Blend', 'mix', optionsOf(BLEND), (v) => v.data === 'color'), tick('clamp', 'Keep the share within 0 to 1', true)],
  inputs: [num('factor', 'Share of B', 0.5, { min: 0, max: 1 }), typed('a', 'A'), typed('b', 'B')], outputs: [typed('value', 'Value')],
  run: (c) => {
    const data = c.p('data') as NumKind, w = WIDTH[data], blend = data === 'color' ? BLEND[c.p('blend')][1] : BLEND.mix[1], lim = c.p<boolean>('clamp')
    return { value: c.each(data, ['factor', 'a', 'b'], ([f, a, b], n, out) => {
      for (let i = 0; i < n; i++) {
        const t = lim ? Math.max(0, Math.min(1, at(f, i))) : at(f, i)
        if (w === 4) slerp(a, b, i, t, out)
        else for (let k = 0; k < w; k++) out[i * w + k] = at(a, i, k) * (1 - t) + blend(at(a, i, k), at(b, i, k)) * t
      }
    }) }
  }
})

/** A line through given points, smooth and never beyond them. */
export function curveThrough(pts: [number, number][]): (x: number) => number {
  const n = pts.length
  if (n < 2) return () => pts[0]?.[1] ?? 0
  const d = pts.slice(1).map((p, i) => (p[1] - pts[i][1]) / Math.max(1e-9, p[0] - pts[i][0]))
  const m = pts.map((_, i) => (i === 0 ? d[0] : i === n - 1 ? d[n - 2] : d[i - 1] * d[i] <= 0 ? 0 : (2 * d[i - 1] * d[i]) / (d[i - 1] + d[i])))
  return (x) => {
    if (x <= pts[0][0]) return pts[0][1]
    if (x >= pts[n - 1][0]) return pts[n - 1][1]
    let i = 0
    while (x > pts[i + 1][0]) i++
    const h = pts[i + 1][0] - pts[i][0], t = (x - pts[i][0]) / Math.max(1e-9, h), u = 1 - t
    return pts[i][1] * (1 + 2 * t) * u * u + m[i] * h * t * u * u + pts[i + 1][1] * t * t * (3 - 2 * t) - m[i + 1] * h * t * t * u
  }
}
define({
  type: 'float_curve', label: 'Curve', group: M, note: 'Reads a number off a curve you draw: how thickness, size or height runs from start to end.',
  params: [{ key: 'curve', label: 'Curve', kind: 'curve', def: [[0, 0], [1, 1]] }],
  inputs: [num('value', 'Value', 0.5), num('factor', 'Strength', 1, { min: 0, max: 1 })], outputs: [num('value', 'Value')],
  run: (c) => {
    const f = curveThrough(c.p<[number, number][]>('curve'))
    return { value: c.each('float', ['value', 'factor'], ([v, k], n, out) => { for (let i = 0; i < n; i++) out[i] = at(v, i) + (f(at(v, i)) - at(v, i)) * at(k, i) }) }
  }
})

// ── Colours ──

const hexRgb = (h: string): number[] => { const x = parseInt(h.slice(1), 16); return [((x >> 16) & 255) / 255, ((x >> 8) & 255) / 255, (x & 255) / 255] }
define({
  type: 'color_ramp', label: 'Colour ramp', group: 'Colours', note: 'Turns 0 to 1 into a colour along a ramp.',
  params: [{ key: 'stops', label: 'Colours', kind: 'stops', def: [{ at: 0, color: '#1b1b1b' }, { at: 1, color: '#f2f2f2' }] }, choose('ease', 'Between', 'linear', [['linear', 'Straight'], ['smooth', 'Smooth'], ['step', 'Hard steps']])],
  inputs: [num('value', 'Value', 0.5)], outputs: [col('color', 'Colour')],
  run: (c) => {
    const stops = c.p<{ at: number; color: string }[]>('stops').map((s) => ({ at: s.at, c: hexRgb(s.color) })), ease = c.p('ease')
    return { color: c.each('color', ['value'], ([v], n, out) => {
      for (let i = 0; i < n; i++) {
        const x = at(v, i)
        let j = 0
        while (j < stops.length - 1 && x >= stops[j + 1].at) j++
        const a = stops[j], b = stops[Math.min(j + 1, stops.length - 1)]
        let t = b.at > a.at ? Math.max(0, Math.min(1, (x - a.at) / (b.at - a.at))) : 0
        t = ease === 'step' ? 0 : ease === 'smooth' ? EASE.smooth(t) : t
        for (let k = 0; k < 3; k++) out[i * 3 + k] = a.c[k] * (1 - t) + b.c[k] * t
      }
    }) }
  }
})
export function hsv(h: number, s: number, v: number): [number, number, number] {
  const f = (n: number): number => { const k = (((n + h * 6) % 6) + 6) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)) }
  return [f(5), f(3), f(1)]
}
export function toHsv(r: number, g: number, b: number): [number, number, number] {
  const v = Math.max(r, g, b), c = v - Math.min(r, g, b)
  const h = !c ? 0 : v === r ? (g - b) / c : v === g ? 2 + (b - r) / c : 4 + (r - g) / c
  return [((h / 6) % 1 + 1) % 1, v ? c / v : 0, v]
}
const MODEL = choose('model', 'As', 'rgb', [['rgb', 'Red, green, blue'], ['hsv', 'Hue, saturation, brightness']])
define({
  type: 'combine_color', label: 'Make colour', group: 'Colours', note: 'A colour from three numbers, 0 to 1.', params: [MODEL],
  inputs: [num('x', 'Red or hue', 0, { min: 0, max: 1 }), num('y', 'Green or saturation', 0, { min: 0, max: 1 }), num('z', 'Blue or brightness', 0, { min: 0, max: 1 })], outputs: [col('color', 'Colour')],
  run: (c) => {
    const h = c.p('model') === 'hsv'
    return { color: c.each('color', ['x', 'y', 'z'], ([x, y, z], n, out) => { for (let i = 0; i < n; i++) out.set(h ? hsv(at(x, i), at(y, i), at(z, i)) : [at(x, i), at(y, i), at(z, i)], i * 3) }) }
  }
})
define({
  type: 'separate_color', label: 'Split colour', group: 'Colours', note: 'The three numbers of a colour.', params: [MODEL],
  inputs: [col('color', 'Colour')], outputs: [num('x', 'Red or hue'), num('y', 'Green or saturation'), num('z', 'Blue or brightness')],
  run: (c) => {
    const h = c.p('model') === 'hsv'
    const one = (k: number): Raw => c.each('float', ['color'], ([a], n, out) => { for (let i = 0; i < n; i++) out[i] = h ? toHsv(at(a, i), at(a, i, 1), at(a, i, 2))[k] : at(a, i, k) })
    return { x: one(0), y: one(1), z: one(2) }
  }
})

// ── Vectors ──

type V3 = [number, number, number]
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const len = (a: V3): number => Math.hypot(...a)
const each3 = (a: V3, b: V3, f: (x: number, y: number) => number): V3 => [f(a[0], b[0]), f(a[1], b[1]), f(a[2], b[2])]
const unit = (a: V3): V3 => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l] }
const VEC: Record<string, [string, number, 'vector' | 'float', (a: V3, b: V3, s: number) => V3 | number]> = {
  add: ['Add', 2, 'vector', (a, b) => each3(a, b, (x, y) => x + y)], subtract: ['Subtract', 2, 'vector', (a, b) => each3(a, b, (x, y) => x - y)], multiply: ['Multiply each', 2, 'vector', (a, b) => each3(a, b, (x, y) => x * y)],
  divide: ['Divide each', 2, 'vector', (a, b) => each3(a, b, (x, y) => (y ? x / y : 0))], scale: ['Scale', 1, 'vector', (a, _, s) => [a[0] * s, a[1] * s, a[2] * s]],
  length: ['Length', 1, 'float', (a) => len(a)], distance: ['Distance', 2, 'float', (a, b) => len(each3(a, b, (x, y) => x - y))], dot: ['How far along each other', 2, 'float', dot],
  normalize: ['Length of one', 1, 'vector', unit], cross: ['Square to both', 2, 'vector', cross], project: ['Shadow on B', 2, 'vector', (a, b) => { const l = dot(b, b), k = l ? dot(a, b) / l : 0; return [b[0] * k, b[1] * k, b[2] * k] }],
  reflect: ['Bounced off B', 2, 'vector', (a, b) => { const n = unit(b), d = 2 * dot(a, n); return [a[0] - d * n[0], a[1] - d * n[1], a[2] - d * n[2]] }],
  min: ['Smaller of each', 2, 'vector', (a, b) => each3(a, b, Math.min)], max: ['Larger of each', 2, 'vector', (a, b) => each3(a, b, Math.max)], abs: ['Without signs', 1, 'vector', (a) => each3(a, a, Math.abs)],
  floor: ['Round down', 1, 'vector', (a) => each3(a, a, Math.floor)], fract: ['Only decimals', 1, 'vector', (a) => each3(a, a, (x) => x - Math.floor(x))], snap: ['Snap to steps', 2, 'vector', (a, b) => each3(a, b, (x, y) => (y ? Math.round(x / y) * y : x))],
  modulo: ['Remainder', 2, 'vector', (a, b) => each3(a, b, (x, y) => (y ? x - y * Math.floor(x / y) : 0))], sin: ['Sine (degrees)', 1, 'vector', (a) => each3(a, a, (x) => Math.sin(x * RAD))]
}
const v3 = (a: Arg, i: number): V3 => [at(a, i), at(a, i, 1), at(a, i, 2)]
define({
  type: 'vector_math', label: 'Vector maths', group: V, note: 'Sums on three numbers at once: add, scale, length, distance, cross product.',
  params: [choose('op', 'Sum', 'add', optionsOf(VEC))],
  inputs: [vec('a', 'A'), vec('b', 'B', [0, 0, 0], { when: (v) => VEC[String(v.op)][1] > 1 }), num('scale', 'Scale', 1, { when: (v) => v.op === 'scale' })],
  outputs: [vec('vector', 'Vector', undefined, { when: (v) => VEC[String(v.op)][2] === 'vector' }), num('value', 'Value', 0, { when: (v) => VEC[String(v.op)][2] === 'float' })],
  run: (c) => {
    const op = c.p('op'), [, n, kind, fn] = VEC[op], w = WIDTH[kind]
    const out = c.each(kind, op === 'scale' ? ['a', 'scale'] : ['a', 'b'].slice(0, n), ([a, b], m, o) => {
      for (let i = 0; i < m; i++) {
        const r = fn(v3(a, i), b && op !== 'scale' ? v3(b, i) : [0, 0, 0], op === 'scale' ? at(b, i) : 1)
        if (typeof r === 'number') o[i] = r
        else o.set(r, i * w)
      }
    })
    return kind === 'vector' ? { vector: out } : { value: out }
  }
})
define({
  type: 'combine_xyz', label: 'Make vector', group: V, note: 'Three numbers into one vector. x is right, y is up, z comes toward you.', params: [],
  inputs: [num('x', 'X'), num('y', 'Y'), num('z', 'Z')], outputs: [vec('vector', 'Vector')],
  run: (c) => ({ vector: c.each('vector', ['x', 'y', 'z'], (a, n, out) => { for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) out[i * 3 + k] = at(a[k], i) }) })
})
define({
  type: 'separate_xyz', label: 'Split vector', group: V, note: 'The three numbers of a vector.', params: [],
  inputs: [vec('vector', 'Vector')], outputs: [num('x', 'X'), num('y', 'Y'), num('z', 'Z')],
  run: (c) => {
    const one = (k: number): Raw => c.each('float', ['vector'], ([a], n, out) => { for (let i = 0; i < n; i++) out[i] = at(a, i, k) })
    return { x: one(0), y: one(1), z: one(2) }
  }
})

// ── Turns ──

const quat = (a: Arg, i: number, q = new Quaternion()): Quaternion => q.set(at(a, i), at(a, i, 1), at(a, i, 2), at(a, i, 3))
define({
  type: 'rotate_vector', label: 'Turn vector', group: V, note: 'A vector turned.', params: [tick('inverse', 'Turn it back instead')],
  inputs: [vec('vector', 'Vector', [0, 1, 0]), rot('rotation', 'Turn')], outputs: [vec('vector', 'Vector')],
  run: (c) => {
    const back = c.p<boolean>('inverse'), v = new Vector3(), q = new Quaternion()
    return { vector: c.each('vector', ['vector', 'rotation'], ([a, r], n, out) => { for (let i = 0; i < n; i++) { quat(r, i, q); if (back) q.invert(); v.set(...v3(a, i)).applyQuaternion(q).toArray(out as unknown as number[], i * 3) } }) }
  }
})
define({
  type: 'rotate_rotation', label: 'Add turns', group: V, note: 'One turn after another.', params: [choose('space', 'Second turn about', 'own', [['own', 'The turned axes'], ['world', 'The fixed axes']]), tick('inverse', 'Undo the second instead')],
  inputs: [rot('rotation', 'Turn'), rot('by', 'By')], outputs: [rot('rotation', 'Turn')],
  run: (c) => {
    const own = c.p('space') === 'own', back = c.p<boolean>('inverse'), p = new Quaternion(), q = new Quaternion()
    return { rotation: c.each('rotation', ['rotation', 'by'], ([a, b], n, out) => { for (let i = 0; i < n; i++) { quat(a, i, p); quat(b, i, q); if (back) q.invert(); (own ? p.multiply(q) : p.premultiply(q)).toArray(out as unknown as number[], i * 4) } }) }
  }
})
define({
  type: 'axis_angle', label: 'Turn about an axis', group: V, note: 'A turn of so many degrees about any axis.', params: [],
  inputs: [vec('axis', 'Axis', [0, 1, 0]), num('angle', 'Angle', 0, { unit: '°' })], outputs: [rot('rotation', 'Turn')],
  run: (c) => {
    const q = new Quaternion(), v = new Vector3()
    return { rotation: c.each('rotation', ['axis', 'angle'], ([a, r], n, out) => { for (let i = 0; i < n; i++) { v.set(...v3(a, i)); (v.lengthSq() ? q.setFromAxisAngle(v.normalize(), at(r, i) * RAD) : q.identity()).toArray(out as unknown as number[], i * 4) } }) }
  }
})
define({
  type: 'align_to_vector', label: 'Point along', group: V, note: 'Turns so one axis points along a vector: grass along the ground\'s normal, needles along a branch.',
  params: [choose('axis', 'Axis', 'y', [['x', 'X'], ['y', 'Y'], ['z', 'Z']])],
  inputs: [rot('rotation', 'Turn'), num('factor', 'How far', 1, { min: 0, max: 1 }), vec('vector', 'Along', [0, 1, 0])], outputs: [rot('rotation', 'Turn')],
  run: (c) => {
    const ax = new Vector3(+(c.p('axis') === 'x'), +(c.p('axis') === 'y'), +(c.p('axis') === 'z')), q = new Quaternion(), t = new Quaternion(), id = new Quaternion(), v = new Vector3(), w = new Vector3()
    return { rotation: c.each('rotation', ['rotation', 'factor', 'vector'], ([r, f, a], n, out) => {
      for (let i = 0; i < n; i++) {
        quat(r, i, q)
        v.set(...v3(a, i))
        if (v.lengthSq() > 1e-12) q.premultiply(id.identity().slerp(t.setFromUnitVectors(w.copy(ax).applyQuaternion(q), v.normalize()), Math.max(0, Math.min(1, at(f, i)))))
        q.toArray(out as unknown as number[], i * 4)
      }
    }) }
  }
})
define({
  type: 'axes_to_rotation', label: 'Turn from two axes', group: V, note: 'A turn whose y points along one vector and whose x leans toward another.', params: [],
  inputs: [vec('up', 'Y along', [0, 1, 0]), vec('side', 'X toward', [1, 0, 0])], outputs: [rot('rotation', 'Turn')],
  run: (c) => {
    const y = new Vector3(), x = new Vector3(), z = new Vector3(), m = new Matrix4(), q = new Quaternion()
    return { rotation: c.each('rotation', ['up', 'side'], ([a, b], n, out) => {
      for (let i = 0; i < n; i++) {
        y.set(...v3(a, i))
        if (!y.lengthSq()) y.set(0, 1, 0)
        y.normalize()
        x.set(...v3(b, i)).addScaledVector(y, -x.dot(y))
        if (x.lengthSq() < 1e-10) x.set(Math.abs(y.x) > 0.9 ? 0 : 1, 0, Math.abs(y.x) > 0.9 ? 1 : 0).addScaledVector(y, -x.dot(y))
        x.normalize()
        q.setFromRotationMatrix(m.makeBasis(x, y, z.crossVectors(x, y))).toArray(out as unknown as number[], i * 4)
      }
    }) }
  }
})

// ── Patterns ──

const POS = vec('vector', 'Where', undefined, { implicit: 'position' }), SCALE = num('scale', 'Size', 100, { unit: 'px', min: 0.01 }), SEED = int('seed', 'Seed', 0)

define({
  type: 'random_value', label: 'Random', group: P, note: 'A random value for every point, face or copy: the same one each time for the same seed.',
  params: [dataKind('float', [['float', 'Number'], ['int', 'Whole number'], ['bool', 'Yes or no'], ['vector', 'Vector'], ['color', 'Colour']])],
  inputs: [
    typed('min', 'From', { when: (v) => isNot(v, 'data', 'bool', 'color') }), typed('max', 'To', { def: 1, when: (v) => isNot(v, 'data', 'bool', 'color') }),
    num('chance', 'Chance of yes', 0.5, { min: 0, max: 1, when: (v) => v.data === 'bool' }), col('from', 'From', '#6b4a34', { when: (v) => v.data === 'color' }), col('to', 'To', '#e0c39a', { when: (v) => v.data === 'color' }), int('id', 'For each', undefined, { implicit: 'id' }), SEED
  ],
  outputs: [typed('value', 'Value')],
  run: (c) => {
    const data = c.p('data') as NumKind, w = WIDTH[data]
    if (data === 'bool') return { value: c.each('bool', ['chance', 'id', 'seed'], ([p, id, s], n, out) => { for (let i = 0; i < n; i++) out[i] = +(random(at(id, i), at(s, i)) < at(p, i)) }) }
    if (data === 'color') return { value: c.each('color', ['from', 'to', 'id', 'seed'], ([a, b, id, s], n, out) => {
      for (let i = 0; i < n; i++) {
        const r = random(at(id, i), at(s, i))
        for (let k = 0; k < 3; k++) out[i * 3 + k] = at(a, i, k) + (at(b, i, k) - at(a, i, k)) * r
      }
    }) }
    return { value: c.each(data, ['min', 'max', 'id', 'seed'], ([a, b, id, s], n, out) => {
      for (let i = 0; i < n; i++) for (let k = 0; k < w; k++) {
        const r = random(at(id, i), at(s, i), k), lo = at(a, i, k), hi = at(b, i, k)
        // Whole numbers: both ends as likely as the rest.
        out[i * w + k] = data === 'int' ? Math.min(Math.max(lo, hi), Math.floor(Math.min(lo, hi) + r * (Math.abs(hi - lo) + 1))) : lo + (hi - lo) * r
      }
    }) }
  }
})

define({
  type: 'noise', label: 'Noise', group: P, note: 'Soft, natural unevenness: hills, clumps, wobble. Value is 0 to 1; Vector moves things each their own way.',
  params: [choose('type', 'Look', 'soft', [['soft', 'Soft'], ['ridged', 'Ridges'], ['billow', 'Puffs']])],
  inputs: [POS, SCALE, num('detail', 'Detail', 2, { min: 0, max: 12 }), num('roughness', 'Roughness', 0.5, { min: 0, max: 1 }), num('lacunarity', 'Fineness step', 2, { min: 1, max: 4 }), num('distortion', 'Distortion', 0), SEED, num('phase', 'Change', 0)],
  outputs: [num('value', 'Value'), vec('vector', 'Vector')],
  run: (c) => {
    const type = c.p('type'), names = ['vector', 'scale', 'detail', 'roughness', 'lacunarity', 'distortion', 'seed', 'phase']
    const make = (w: 1 | 3): Raw => c.each(w === 1 ? 'float' : 'vector', names, ([p, s, d, r, l, x, seed, ph], n, out) => {
      for (let i = 0; i < n; i++) {
        const k = 1 / (at(s, i) || 1), sd = at(seed, i), w0 = at(ph, i)
        // Moving slantwise through the pattern looks like it changes in place.
        let px = at(p, i) * k + w0 * 0.61, py = at(p, i, 1) * k + w0 * 0.53, pz = at(p, i, 2) * k + w0 * 0.59
        const bend = at(x, i)
        if (bend) {
          const dx = fbm3(px + 13.7, py, pz, 0, 0.5, 2, sd + 901), dy = fbm3(px, py + 31.1, pz, 0, 0.5, 2, sd + 902), dz = fbm3(px, py, pz + 7.3, 0, 0.5, 2, sd + 903)
          px += dx * bend
          py += dy * bend
          pz += dz * bend
        }
        for (let q = 0; q < w; q++) {
          const v = fbm3(px, py, pz, at(d, i), at(r, i), at(l, i), sd + q * 7919)
          out[i * w + q] = w === 3 ? v : type === 'ridged' ? 1 - Math.min(1, Math.abs(v) * 2) : type === 'billow' ? Math.min(1, Math.abs(v) * 2) : Math.max(0, Math.min(1, v * 0.72 + 0.5))
        }
      }
    })
    return { value: make(1), vector: make(3) }
  }
})

define({
  type: 'voronoi', label: 'Cells', group: P, note: 'Cells round scattered seeds: cobbles, cracks, scales. Distance grows from each middle; Edge is 0 on the cracks.',
  params: [tick('flat', 'Flat cells (ignore z)')],
  inputs: [POS, SCALE, num('jitter', 'Irregular', 1, { min: 0, max: 1 }), SEED],
  outputs: [num('distance', 'Distance'), num('edge', 'Edge'), num('cell', 'Cell number, 0 to 1'), vec('position', 'Middle')],
  run: (c) => {
    const flat = c.p<boolean>('flat')
    const make = (w: 1 | 3, get: (v: ReturnType<typeof voronoi3>, s: number) => number[]): Raw => c.each(w === 1 ? 'float' : 'vector', ['vector', 'scale', 'jitter', 'seed'], ([p, s, j, seed], n, out) => {
      for (let i = 0; i < n; i++) {
        const z = at(s, i) || 1
        out.set(get(voronoi3(at(p, i) / z, at(p, i, 1) / z, at(p, i, 2) / z, at(j, i), at(seed, i), flat), z), i * w)
      }
    })
    return { distance: make(1, (v) => [v.d1]), edge: make(1, (v) => [v.d2 - v.d1]), cell: make(1, (v) => [v.cell]), position: make(3, (v, s) => v.at.map((x) => x * s)) }
  }
})

define({
  type: 'wave', label: 'Waves', group: P, note: 'Even ripples along a direction or round the middle, 0 to 1.',
  params: [choose('mode', 'Run', 'bands', [['bands', 'Along a direction'], ['rings', 'Round the middle']]), choose('shape', 'Shape', 'sine', [['sine', 'Smooth'], ['saw', 'Sawtooth'], ['triangle', 'Zigzag'], ['square', 'Steps']])],
  inputs: [POS, vec('direction', 'Direction', [1, 0, 0], { when: (v) => v.mode === 'bands' }), num('length', 'Wave length', 100, { unit: 'px', min: 0.01 }), num('phase', 'Shift', 0, { unit: '°' })], outputs: [num('value', 'Value')],
  run: (c) => {
    const rings = c.p('mode') === 'rings', shape = c.p('shape')
    return { value: c.each('float', rings ? ['vector', 'length', 'phase'] : ['vector', 'length', 'phase', 'direction'], ([p, l, ph, d], n, out) => {
      for (let i = 0; i < n; i++) {
        const v = v3(p, i), along = rings ? len(v) : dot(v, unit(v3(d, i))), t = along / (at(l, i) || 1) - at(ph, i) / 360, f = t - Math.floor(t)
        out[i] = shape === 'sine' ? 0.5 + 0.5 * Math.sin(t * Math.PI * 2) : shape === 'saw' ? f : shape === 'triangle' ? 1 - Math.abs(f * 2 - 1) : +(f < 0.5)
      }
    }) }
  }
})

define({
  type: 'gradient', label: 'Gradient', group: P, note: '0 to 1 across a distance: along a direction, outward from a place, or round an axis.',
  params: [choose('mode', 'Run', 'linear', [['linear', 'Along a direction'], ['sphere', 'Outward from a place'], ['angle', 'Round the y axis']]), choose('ease', 'Shape', 'linear', [['linear', 'Straight'], ['smooth', 'Smooth']])],
  inputs: [POS, vec('center', 'From', [0, 0, 0]), vec('direction', 'Direction', [0, 1, 0], { when: (v) => v.mode === 'linear' }), num('length', 'Over', 100, { unit: 'px', min: 0.01, when: (v) => v.mode !== 'angle' })], outputs: [num('value', 'Value')],
  run: (c) => {
    const mode = c.p('mode'), ease = EASE[c.p('ease')]
    const names = mode === 'linear' ? ['vector', 'center', 'length', 'direction'] : mode === 'sphere' ? ['vector', 'center', 'length'] : ['vector', 'center']
    return { value: c.each('float', names, ([p, o, l, d], n, out) => {
      for (let i = 0; i < n; i++) {
        const v = each3(v3(p, i), v3(o, i), (x, y) => x - y)
        const t = mode === 'angle' ? (Math.atan2(-v[2], v[0]) / (Math.PI * 2) + 1) % 1 : (mode === 'linear' ? dot(v, unit(v3(d, i))) : len(v)) / (at(l, i) || 1)
        out[i] = ease(Math.max(0, Math.min(1, t)))
      }
    }) }
  }
})
define({
  type: 'checker', label: 'Checks', group: P, note: 'Yes and no in turn, like a chessboard.', params: [],
  inputs: [POS, SCALE], outputs: [yes('value', 'Value')],
  run: (c) => ({ value: c.each('bool', ['vector', 'scale'], ([p, s], n, out) => { for (let i = 0; i < n; i++) { const k = at(s, i) || 1; out[i] = (((Math.floor(at(p, i) / k + 1e-4) + Math.floor(at(p, i, 1) / k + 1e-4) + Math.floor(at(p, i, 2) / k + 1e-4)) % 2) + 2) % 2 } }) })
})
define({
  type: 'white_noise', label: 'Random by place', group: P, note: 'A random number for a place rather than for a point: things at the same place get the same one.', params: [],
  inputs: [POS, SEED], outputs: [num('value', 'Value')],
  run: (c) => ({ value: c.each('float', ['vector', 'seed'], ([p, s], n, out) => { for (let i = 0; i < n; i++) out[i] = hash4(Math.round(at(p, i) * 100), Math.round(at(p, i, 1) * 100), Math.round(at(p, i, 2) * 100), at(s, i)) }) })
})

// ── Choices ──

/** Picks per element between values that may differ from point to point. */
function pickField(kind: NumKind, which: NumVal, list: () => NumVal[], index: (x: number) => number): Raw {
  const vals = list(), w = WIDTH[kind]
  const f: FieldFn = (ctx) => {
    const s = run(which, ctx), as = vals.map((v) => run(v, ctx)), out = new Float32Array(ctx.n * w)
    for (let i = 0; i < ctx.n; i++) {
      const a = as[index(s.d[i * s.s])]
      if (a) for (let k = 0; k < w; k++) out[i * w + k] = a.d[i * a.s + k]
    }
    return out
  }
  return { f }
}
define({
  type: 'switch', label: 'Switch', group: L, note: 'One thing or another: geometry by a tick box, or a value point by point. Only the side in use is worked out.',
  params: [dataKind('geometry', ANY_KINDS)],
  inputs: [yes('switch', 'Switch'), typed('no', 'No'), typed('yes', 'Yes')], outputs: [typed('value', 'Result')],
  run: (c) => {
    const s = c.num('switch'), kind = c.p('data') as Kind
    if (s.c) return { value: c.val(s.c[0] > 0 ? 'yes' : 'no') }
    if (kind === 'geometry' || kind === 'string' || kind === 'object') throw new Error('Switching geometry takes one yes or no, not one per point.')
    return { value: pickField(kind, s, () => [c.num('no'), c.num('yes')], (x) => (x > 0 ? 1 : 0)) }
  }
})
const SLOTS = [0, 1, 2, 3, 4, 5, 6, 7]
define({
  type: 'index_switch', label: 'Pick by number', group: L, note: 'One of up to eight things, by number from 0.',
  params: [dataKind('geometry', ANY_KINDS), { key: 'items', label: 'How many', kind: 'number', def: 3, min: 2, max: 8, step: 1 }],
  inputs: [int('index', 'Number', 0, { min: 0 }), ...SLOTS.map((k) => typed(`item${k}`, `Item ${k}`, { when: (v: Values) => k < Number(v.items) }))], outputs: [typed('value', 'Result')],
  run: (c) => {
    const s = c.num('index'), kind = c.p('data') as Kind, n = Math.round(c.p<number>('items')), wrap = (x: number): number => ((Math.round(x) % n) + n) % n
    if (s.c) return { value: c.val(`item${wrap(s.c[0])}`) }
    if (kind === 'geometry' || kind === 'string' || kind === 'object') throw new Error('Picking geometry takes one number, not one per point.')
    return { value: pickField(kind, s, () => SLOTS.slice(0, n).map((k) => c.num(`item${k}`)), wrap) }
  }
})

export { at }
