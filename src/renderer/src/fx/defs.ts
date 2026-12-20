// Live layer effects: non-destructive looks applied when the picture is
// composited (drop shadows, glows, strokes, overlays, shine sweeps, bloom,
// glitch, frosted glass, reveals). Every numeric setting can be keyframed on
// the timeline as the channel "fx:<id>:<param>".
//
// Pure data; the drawing lives in apply.ts.

export type FxParamKind = 'number' | 'color' | 'option' | 'toggle' | 'text'

export interface FxParam {
  key: string
  label: string
  kind: FxParamKind
  def: number | string
  min?: number
  max?: number
  step?: number
  unit?: string
  options?: { value: string; label: string }[]
  /** One line explaining what it does. */
  hint?: string
}

export type FxGroup = 'Shadow and glow' | 'Fill and stroke' | 'Light' | 'Stylize' | 'Glitch' | 'Reveal' | 'Glass and motion'

export interface FxDef {
  type: string
  label: string
  group: FxGroup
  hint: string
  params: FxParam[]
}

const BLENDS = [
  { value: 'source-over', label: 'Normal' }, { value: 'multiply', label: 'Multiply' }, { value: 'screen', label: 'Screen' },
  { value: 'overlay', label: 'Overlay' }, { value: 'soft-light', label: 'Soft light' }, { value: 'hard-light', label: 'Hard light' },
  { value: 'color', label: 'Color' }, { value: 'color-dodge', label: 'Color dodge' }, { value: 'lighter', label: 'Add' },
  { value: 'difference', label: 'Difference' }
]

const num = (key: string, label: string, def: number, min: number, max: number, step = 1, unit = '', hint?: string): FxParam =>
  ({ key, label, kind: 'number', def, min, max, step, unit, hint })
const color = (key: string, label: string, def: string): FxParam => ({ key, label, kind: 'color', def })
const option = (key: string, label: string, def: string, options: { value: string; label: string }[]): FxParam =>
  ({ key, label, kind: 'option', def, options })
const toggle = (key: string, label: string, def: boolean): FxParam => ({ key, label, kind: 'toggle', def: def ? 1 : 0, min: 0, max: 1, step: 1 })
const opacity = (def = 0.6): FxParam => num('opacity', 'Opacity', def, 0, 1, 0.01)

export const FX_DEFS: FxDef[] = [
  {
    type: 'drop-shadow', label: 'Drop shadow', group: 'Shadow and glow',
    hint: 'A soft shadow cast behind the layer.',
    params: [color('color', 'Color', '#000000'), opacity(0.45), num('angle', 'Angle', 90, -360, 360, 1, '°', '90 falls straight down.'), num('distance', 'Distance', 12, 0, 500, 1, 'px'), num('blur', 'Softness', 24, 0, 300, 1, 'px'), num('spread', 'Spread', 0, 0, 60, 1, 'px')]
  },
  {
    type: 'outer-glow', label: 'Outer glow', group: 'Shadow and glow',
    hint: 'Light spilling out around the edges: neon, magic, highlights.',
    params: [color('color', 'Color', '#4cc9ff'), opacity(0.9), num('size', 'Size', 24, 0, 300, 1, 'px'), num('strength', 'Strength', 2, 1, 6, 1), option('mode', 'Build-up', 'source-over', [{ value: 'source-over', label: 'Soft' }, { value: 'lighter', label: 'Hot' }])]
  },
  {
    type: 'inner-shadow', label: 'Inner shadow', group: 'Shadow and glow',
    hint: 'A shadow inside the edges, so the layer looks pressed in.',
    params: [color('color', 'Color', '#000000'), opacity(0.5), num('angle', 'Angle', 90, -360, 360, 1, '°'), num('distance', 'Distance', 6, 0, 200, 1, 'px'), num('size', 'Softness', 12, 0, 200, 1, 'px')]
  },
  {
    type: 'inner-glow', label: 'Inner glow', group: 'Shadow and glow',
    hint: 'Light along the inside of the edges.',
    params: [color('color', 'Color', '#ffffff'), opacity(0.7), num('size', 'Size', 18, 0, 200, 1, 'px'), option('mode', 'Blend', 'screen', BLENDS)]
  },
  {
    type: 'long-shadow', label: 'Long shadow', group: 'Shadow and glow',
    hint: 'A flat-design shadow that stretches far in one direction.',
    params: [color('color', 'Color', '#000000'), opacity(0.35), num('angle', 'Angle', 45, -360, 360, 1, '°'), num('length', 'Length', 120, 1, 1200, 1, 'px'), toggle('fade', 'Fade out', true)]
  },
  {
    type: 'stroke', label: 'Stroke', group: 'Fill and stroke',
    hint: 'An outline around the layer\'s shape: stickers, badges, comic lettering.',
    params: [color('color', 'Color', '#ffffff'), opacity(1), num('width', 'Width', 6, 0.5, 80, 0.5, 'px'), option('position', 'Position', 'outside', [{ value: 'outside', label: 'Outside' }, { value: 'center', label: 'Center' }, { value: 'inside', label: 'Inside' }])]
  },
  {
    type: 'color-overlay', label: 'Color overlay', group: 'Fill and stroke',
    hint: 'Paints the layer in one color, keeping its shape.',
    params: [color('color', 'Color', '#ff3d7f'), opacity(1), option('blend', 'Blend', 'source-over', BLENDS)]
  },
  {
    type: 'gradient-overlay', label: 'Gradient overlay', group: 'Fill and stroke',
    hint: 'Paints a gradient across the layer. Animate Offset for flowing color.',
    params: [
      color('color1', 'From', '#7b2ff7'), color('color2', 'To', '#f107a3'), color('color3', 'Then', ''),
      opacity(1), num('angle', 'Angle', 90, -360, 360, 1, '°'), num('offset', 'Offset', 0, -2, 2, 0.01, '', 'Slides the colors along; animate it for a flowing gradient.'),
      option('style', 'Style', 'linear', [{ value: 'linear', label: 'Linear' }, { value: 'radial', label: 'Radial' }, { value: 'conic', label: 'Conic' }]),
      option('blend', 'Blend', 'source-over', BLENDS)
    ]
  },
  {
    type: 'shine', label: 'Shine sweep', group: 'Light',
    hint: 'A band of light that sweeps across: buttons, badges, gold text.',
    params: [
      color('color', 'Color', '#ffffff'), opacity(0.8), num('width', 'Width', 18, 1, 100, 1, '%'), num('angle', 'Angle', 20, -90, 90, 1, '°'),
      num('position', 'Position', 0.5, -0.5, 1.5, 0.01, '', 'Where the band is, 0 (start) to 1 (end). Animate it, or use Sweeps.'),
      num('cycles', 'Sweeps per loop', 1, 0, 12, 1, '', '0 holds the band at Position; more sweeps it across that many times per timeline loop.'),
      num('pause', 'Rest between', 0.5, 0, 0.95, 0.01, '', 'Share of each sweep spent waiting.'),
      option('blend', 'Blend', 'screen', BLENDS)
    ]
  },
  {
    type: 'bloom', label: 'Bloom', group: 'Light',
    hint: 'Bright parts glow and bleed light, like a camera lens.',
    params: [num('threshold', 'Threshold', 0.55, 0, 1, 0.01), num('radius', 'Radius', 28, 1, 300, 1, 'px'), num('strength', 'Strength', 0.9, 0, 4, 0.05)]
  },
  {
    type: 'chromatic', label: 'Chromatic split', group: 'Glitch',
    hint: 'Pulls the red and blue channels apart, like a cheap lens or a glitch.',
    params: [num('amount', 'Amount', 4, 0, 80, 0.5, 'px'), num('angle', 'Angle', 0, -360, 360, 1, '°')]
  },
  {
    type: 'glitch', label: 'Glitch', group: 'Glitch',
    hint: 'Digital tearing: slices jump sideways and colors split, in bursts.',
    params: [
      num('amount', 'Amount', 0.6, 0, 1, 0.01), num('slices', 'Slices', 8, 1, 40, 1), num('speed', 'Changes per second', 12, 1, 60, 1),
      num('frequency', 'How often', 0.35, 0, 1, 0.01, '', 'Share of the time the layer glitches. 1 glitches all the time.'),
      num('rgb', 'Color split', 6, 0, 60, 0.5, 'px'), num('seed', 'Seed', 1, 0, 999, 1)
    ]
  },
  {
    type: 'noise', label: 'Film grain', group: 'Stylize',
    hint: 'Texture of film or print. Moves every frame when animated.',
    params: [num('amount', 'Amount', 0.25, 0, 1, 0.01), num('size', 'Grain size', 1.5, 1, 8, 0.5, 'px'), toggle('animated', 'Moving grain', true)]
  },
  {
    type: 'scanlines', label: 'Scanlines', group: 'Stylize',
    hint: 'CRT screen lines; they can roll.',
    params: [num('spacing', 'Spacing', 4, 2, 40, 1, 'px'), opacity(0.25), num('roll', 'Roll per loop', 0, 0, 24, 1)]
  },
  {
    type: 'pixelate', label: 'Pixelate', group: 'Stylize',
    hint: 'Big square pixels.',
    params: [num('size', 'Pixel size', 8, 1, 120, 1, 'px')]
  },
  {
    type: 'reflection', label: 'Reflection', group: 'Stylize',
    hint: 'A mirrored copy below, fading out, as on a glossy floor.',
    params: [opacity(0.35), num('gap', 'Gap', 4, -200, 400, 1, 'px'), num('length', 'Length', 0.5, 0.05, 1, 0.01), num('blur', 'Blur', 2, 0, 40, 0.5, 'px')]
  },
  {
    type: 'reveal', label: 'Reveal', group: 'Reveal',
    hint: 'Shows part of the layer. Animate Progress from 0 to 1 for wipes, irises and clock reveals.',
    params: [
      option('style', 'Style', 'wipe-right', [
        { value: 'wipe-right', label: 'Wipe right' }, { value: 'wipe-left', label: 'Wipe left' }, { value: 'wipe-down', label: 'Wipe down' },
        { value: 'wipe-up', label: 'Wipe up' }, { value: 'iris', label: 'Iris' }, { value: 'split', label: 'Split' },
        { value: 'blinds', label: 'Blinds' }, { value: 'clock', label: 'Clock' }, { value: 'diagonal', label: 'Diagonal' }
      ]),
      num('progress', 'Progress', 1, 0, 1, 0.01), num('softness', 'Softness', 12, 0, 300, 1, 'px'), num('bars', 'Bars', 8, 2, 40, 1)
    ]
  },
  {
    type: 'backdrop-blur', label: 'Frosted glass', group: 'Glass and motion',
    hint: 'Blurs whatever is behind the layer\'s shape (glassmorphism). Paint the layer as a translucent panel.',
    params: [num('blur', 'Blur', 24, 0, 200, 1, 'px'), num('saturation', 'Saturation', 1.4, 0, 3, 0.05), num('brightness', 'Brightness', 1.05, 0, 2, 0.01)]
  },
  {
    type: 'motion-blur', label: 'Motion blur', group: 'Glass and motion',
    hint: 'Smears fast movement like a real camera shutter. Only shows while the layer moves.',
    params: [num('shutter', 'Shutter', 0.5, 0.05, 4, 0.05, 'frames', '0.5 is a film camera\'s 180° shutter; more is a longer smear.'), num('samples', 'Samples', 8, 2, 24, 1)]
  }
]

export const FX_TYPES = FX_DEFS.map((d) => d.type)
export const FX_GROUPS: FxGroup[] = ['Shadow and glow', 'Fill and stroke', 'Light', 'Stylize', 'Glitch', 'Reveal', 'Glass and motion']

export const fxDef = (type: string): FxDef | undefined => FX_DEFS.find((d) => d.type === type)

export function defaultFxParams(type: string): Record<string, number | string> {
  return Object.fromEntries((fxDef(type)?.params ?? []).map((p) => [p.key, p.def]))
}

// ── Looks: ready-made stacks ──────────────────────────────────────────────

export interface FxLook {
  id: string
  label: string
  hint: string
  effects: { type: string; params?: Record<string, number | string> }[]
}

export const FX_LOOKS: FxLook[] = [
  {
    id: 'neon', label: 'Neon', hint: 'Glowing tube light.',
    effects: [
      { type: 'outer-glow', params: { color: '#00e5ff', size: 10, strength: 2, opacity: 1, mode: 'lighter' } },
      { type: 'outer-glow', params: { color: '#00a2ff', size: 48, strength: 2, opacity: 0.85, mode: 'source-over' } },
      { type: 'inner-glow', params: { color: '#ffffff', size: 6, opacity: 0.9, mode: 'screen' } }
    ]
  },
  {
    id: 'soft-shadow', label: 'Soft shadow', hint: 'A calm, modern card shadow.',
    effects: [
      { type: 'drop-shadow', params: { opacity: 0.18, distance: 18, blur: 48, angle: 90 } },
      { type: 'drop-shadow', params: { opacity: 0.12, distance: 3, blur: 8, angle: 90 } }
    ]
  },
  {
    id: 'glass', label: 'Glass', hint: 'Frosted glass panel with a bright rim.',
    effects: [
      { type: 'backdrop-blur', params: { blur: 28, saturation: 1.6, brightness: 1.08 } },
      { type: 'stroke', params: { color: '#ffffff', width: 1.5, opacity: 0.45, position: 'inside' } },
      { type: 'inner-glow', params: { color: '#ffffff', size: 24, opacity: 0.25, mode: 'screen' } },
      { type: 'drop-shadow', params: { opacity: 0.25, distance: 20, blur: 50 } }
    ]
  },
  {
    id: 'sticker', label: 'Sticker', hint: 'Thick white die-cut border with a lift.',
    effects: [
      { type: 'stroke', params: { color: '#ffffff', width: 10, position: 'outside', opacity: 1 } },
      { type: 'drop-shadow', params: { opacity: 0.35, distance: 6, blur: 12 } }
    ]
  },
  {
    id: 'gold', label: 'Gold', hint: 'Metallic gold with a sweeping shine.',
    effects: [
      { type: 'gradient-overlay', params: { color1: '#fff3b0', color2: '#d4a017', color3: '#8a5a00', angle: 90, blend: 'source-over' } },
      { type: 'inner-shadow', params: { color: '#5a3a00', opacity: 0.5, distance: 3, size: 6 } },
      { type: 'shine', params: { cycles: 1, opacity: 0.9, width: 14 } },
      { type: 'drop-shadow', params: { opacity: 0.4, distance: 6, blur: 14 } }
    ]
  },
  {
    id: 'chrome', label: 'Chrome', hint: 'Liquid metal.',
    effects: [
      { type: 'gradient-overlay', params: { color1: '#ffffff', color2: '#5b6470', color3: '#e9eef5', angle: 90 } },
      { type: 'stroke', params: { color: '#2b3038', width: 2, position: 'inside', opacity: 0.8 } },
      { type: 'shine', params: { cycles: 1, opacity: 1, width: 10, angle: 30 } }
    ]
  },
  {
    id: 'glitch', label: 'Glitch', hint: 'Bursts of digital tearing.',
    effects: [{ type: 'glitch', params: { amount: 0.7, frequency: 0.3 } }, { type: 'chromatic', params: { amount: 2 } }]
  },
  {
    id: 'retro', label: 'Retro', hint: 'Bold outline and a long 80s shadow.',
    effects: [
      { type: 'stroke', params: { color: '#1b0b3a', width: 4, position: 'outside' } },
      { type: 'long-shadow', params: { color: '#ff2e88', opacity: 1, angle: 45, length: 18, fade: 0 } }
    ]
  },
  {
    id: 'dreamy', label: 'Dreamy', hint: 'Soft bloom and fine grain.',
    effects: [{ type: 'bloom', params: { threshold: 0.45, radius: 40, strength: 1.1 } }, { type: 'noise', params: { amount: 0.12 } }]
  },
  {
    id: 'hologram', label: 'Hologram', hint: 'Cyan glow, scanlines and a flicker of color.',
    effects: [
      { type: 'color-overlay', params: { color: '#38f5ff', blend: 'color', opacity: 0.8 } },
      { type: 'scanlines', params: { spacing: 4, opacity: 0.35, roll: 4 } },
      { type: 'outer-glow', params: { color: '#38f5ff', size: 22, opacity: 0.8 } },
      { type: 'chromatic', params: { amount: 2.5 } }
    ]
  },
  {
    id: 'embossed', label: 'Embossed', hint: 'Soft 3D press, neumorphic.',
    effects: [
      { type: 'drop-shadow', params: { color: '#000000', opacity: 0.25, angle: 45, distance: 10, blur: 22 } },
      { type: 'drop-shadow', params: { color: '#ffffff', opacity: 0.8, angle: 225, distance: 10, blur: 22 } },
      { type: 'inner-glow', params: { color: '#ffffff', size: 10, opacity: 0.35, mode: 'screen' } }
    ]
  }
]

export const lookById = (id: string): FxLook | undefined => FX_LOOKS.find((l) => l.id === id)
