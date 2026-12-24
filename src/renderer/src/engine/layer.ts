import { createCanvas, ctx2d, newId } from './geom'
import type { LayerMotion, SceneAnim } from '../motion/model'

/** A live effect on a layer (see fx/defs.ts). */
export interface LayerFx {
  id: string
  type: string
  on: boolean
  params: Record<string, number | string>
}

export type MatteMode = 'alpha' | 'alpha-inverted' | 'luma' | 'luma-inverted'

/** Another layer whose pixels decide where this one shows (a track matte). */
export interface LayerMatte {
  layer: string
  mode: MatteMode
}

/** Procedural content redrawn for every frame (particles, animated gradients…). */
export interface LayerGenerator {
  type: string
  params: Record<string, number | string>
}

export function cloneFx(fx: LayerFx[]): LayerFx[] {
  return fx.map((f) => ({ ...f, params: { ...f.params } }))
}

export function cloneGenerator(g: LayerGenerator | null): LayerGenerator | null {
  return g ? { type: g.type, params: { ...g.params } } : null
}

export type BlendMode =
  | 'source-over' | 'multiply' | 'screen' | 'overlay' | 'darken' | 'lighten'
  | 'color-dodge' | 'color-burn' | 'hard-light' | 'soft-light' | 'difference'
  | 'exclusion' | 'hue' | 'saturation' | 'color' | 'luminosity'

export const BLEND_MODES: { id: BlendMode; label: string }[] = [
  { id: 'source-over', label: 'Normal' },
  { id: 'multiply', label: 'Multiply' },
  { id: 'screen', label: 'Screen' },
  { id: 'overlay', label: 'Overlay' },
  { id: 'darken', label: 'Darken' },
  { id: 'lighten', label: 'Lighten' },
  { id: 'color-dodge', label: 'Color dodge' },
  { id: 'color-burn', label: 'Color burn' },
  { id: 'hard-light', label: 'Hard light' },
  { id: 'soft-light', label: 'Soft light' },
  { id: 'difference', label: 'Difference' },
  { id: 'exclusion', label: 'Exclusion' },
  { id: 'hue', label: 'Hue' },
  { id: 'saturation', label: 'Saturation' },
  { id: 'color', label: 'Color' },
  { id: 'luminosity', label: 'Luminosity' }
]

export const BLEND_IDS = BLEND_MODES.map((b) => b.id)

export type LayerKind = 'raster' | '3d'

/** How a canvas-level change (crop, resize, rotate, flip) moves 3D content. */
export interface SceneTransform {
  /** Maps an object's old document position to its new one. */
  map: (x: number, y: number) => { x: number; y: number }
  /** Scale applied to object sizes (resize image). */
  scaleX: number
  scaleY: number
  /** Extra on-screen rotation, radians clockwise (rotate image). */
  turn: number
  mirrorX: boolean
  mirrorY: boolean
}

/** A temporary pose for one render of a 3D layer; the scene itself is unchanged. */
export interface ScenePose {
  /** Turns each object in place about its own vertical axis, radians (Motion's turntable). */
  spin: number
  /**
   * Turns the whole scene as one rigid piece around `pivot` (world units),
   * radians. `center` also slides the pivot onto the middle of the view, so
   * the camera looks at it straight on wherever it sits on the canvas.
   * `lean` then tips whatever faces the camera forward (top toward the
   * viewer), radians. Unlike a tilt of the objects, it stays the same through
   * a full turn, so a glossy back never ends up mirroring the lights above.
   */
  orbit?: { yaw: number; pitch: number; lean?: number; pivot: { x: number; y: number; z: number }; center?: boolean }
  /** False leaves out the shadow the objects cast on the canvas behind them. */
  ground?: boolean
  /** Keyframed objects, lights and camera at this moment (Motion). */
  anim?: SceneAnim | null
  /** True asks for the scene's full-quality render; false for the quick one. Default: renderMode.final. */
  final?: boolean
}

/**
 * Set while frames are rendered for an export, so 3D layers give their full
 * quality. Live playback leaves it off and gets the quick render.
 */
export const renderMode = { final: false }

/**
 * A 3D layer's scene. Implemented by the 3D module; the layer canvas always
 * holds the latest render so the compositor can treat every layer alike.
 */
export interface LayerScene {
  /** Re-renders into the layer canvas. */
  render(): void
  resize(width: number, height: number): void
  serialize(): unknown
  /** Deep copy that renders into `target` (layer duplication). */
  clone(target: Layer): LayerScene
  /**
   * A copy with every object moved by a canvas-level change. Returns a new
   * scene so the old one stays intact for undo.
   */
  transformed(t: SceneTransform): LayerScene
  /**
   * Renders a pose into `out` without touching the layer canvas (Motion's
   * turntable loop, and the turning icons of a web export).
   */
  renderPosed?(out: HTMLCanvasElement, pose: ScenePose): void
  /** True when the scene changes with time on its own (point caches), so every moment needs a posed render. */
  timed?(): boolean
  /** Finishes any render still pending, so the layer canvas holds the final picture. */
  settle?(): void
  dispose(): void
}

export class Layer {
  id = newId('layer')
  name: string
  kind: LayerKind
  visible = true
  opacity = 1
  blend: BlendMode = 'source-over'
  locked = false
  /**
   * An opaque background, like paper: erasing, deleting or moving pixels
   * reveals the secondary color instead of transparency (as in Paint).
   */
  paper = false
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  scene: LayerScene | null = null
  /** Keyframes and loops (Motion). Edited through the motion module, with undo. */
  motion: LayerMotion | null = null
  /** Live effects, applied in order when compositing. */
  fx: LayerFx[] = []
  /** Show only where the layer below has pixels (a clipping mask). */
  clip = false
  /** Show only where another layer has pixels (a track matte); that layer is hidden. */
  matte: LayerMatte | null = null
  /** Procedural content; the canvas holds its first frame. */
  generator: LayerGenerator | null = null
  /** Bumped whenever pixels change, so thumbnails know when to refresh. */
  version = 0

  constructor(width: number, height: number, name: string, kind: LayerKind = 'raster') {
    this.name = name
    this.kind = kind
    this.canvas = createCanvas(width, height)
    this.ctx = ctx2d(this.canvas)
  }

  get width(): number {
    return this.canvas.width
  }

  get height(): number {
    return this.canvas.height
  }

  touch(): void {
    this.version++
  }

  /** Swaps in a new pixel buffer (used by resize, crop, rotate). */
  replaceCanvas(canvas: HTMLCanvasElement): void {
    this.canvas = canvas
    this.ctx = ctx2d(canvas)
    this.touch()
  }
}
