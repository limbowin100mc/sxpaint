import { createCanvas, ctx2d, newId } from './geom'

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
