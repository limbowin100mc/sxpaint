// The editor: one document, its history, the viewport and the active tool.
// React reads from it through topic subscriptions (see useEditor); tools and
// the AI bridge call its methods directly.

import { StrokeEngine } from './brushes'
import { toCss, type RGBA } from './color'
import {
  clamp, cloneCanvas, createCanvas, ctx2d, intersectRect, newId, pixelRect, unionRect,
  type Point, type Rect
} from './geom'
import { History, pixelPatch, type HistoryEntry, type HistorySource } from './history'
import {
  Layer, cloneFx, cloneGenerator, type BlendMode, type LayerKind, type LayerScene, type SceneTransform
} from './layer'
import { Selection, type SelectionOp } from './selection'
import { boxBounds, boxFromRect, type Box } from './transform'
import { ui, type ToolId } from '../state/store'
import { cloneMotion, defaultDocMotion, type DocMotion, type Pose } from '../motion/model'
import { poseMatrix, poseOf } from '../motion/render'
import { composeLayers, hasLook, renderLayerAlone } from '../fx/compose'

export type Topic = 'doc' | 'layers' | 'selection' | 'history' | 'view' | 'cursor' | 'tool' | 'ai' | 'floating' | 'motion'

/**
 * Something that takes over a canvas drag before the tool sees it (Motion's
 * on-canvas move handle). `down` returns false to let the tool have it.
 */
export interface StageInterceptor {
  down(p: ToolPointer): boolean
  move(p: ToolPointer): void
  up(p: ToolPointer): void
  /** Cursor while hovering, or null to defer to the tool. */
  cursor(p: ToolPointer): string | null
  /** Draws on the overlay; the context is in stage CSS pixels. */
  overlay(ctx: CanvasRenderingContext2D): void
}

export interface ToolPointer {
  /** Document coordinates (fractional). */
  x: number
  y: number
  /** Stage coordinates in CSS pixels. */
  sx: number
  sy: number
  pressure: number
  /** 0 = primary (left / pen), 2 = secondary (right). */
  button: number
  shift: boolean
  alt: boolean
  ctrl: boolean
  pointerType: string
  time: number
}

export interface Tool {
  id: ToolId
  /** CSS cursor; 'none' makes the editor draw a brush outline of `brushRadius`. */
  cursor(e: ToolPointer | null): string
  brushRadius?(): number
  down?(e: ToolPointer): void
  move?(e: ToolPointer): void
  up?(e: ToolPointer): void
  hover?(e: ToolPointer): void
  doubleClick?(e: ToolPointer): void
  key?(e: KeyboardEvent): boolean
  activate?(): void
  /** Must commit any pending work. */
  deactivate?(): void
  /** True while the tool has something to draw on the active layer preview. */
  hasPreview?(): boolean
  /** Draws pending work onto a copy of the active layer (doc space). */
  preview?(ctx: CanvasRenderingContext2D): void
  /** Draws handles/guides; the context is in stage CSS pixels. */
  overlay?(ctx: CanvasRenderingContext2D): void
  commit?(): void
  /** Returns true if something was cancelled. */
  cancel?(): boolean
  /** A plain (no Ctrl) wheel turn over the stage; true when the tool used it, so the canvas doesn't pan. */
  wheel?(e: ToolPointer, ev: WheelEvent): boolean
}

export interface Floating {
  canvas: HTMLCanvasElement
  box: Box
  layer: Layer
  label: string
  source: HistorySource
  /** Layer pixels before the content was lifted, for undo/cancel. */
  backup: HTMLCanvasElement | null
  liftedFrom: Rect | null
}

export interface ThemeColors {
  ground: string
  checkA: string
  checkB: string
  shadow: string
  handleFill: string
  handleStroke: string
  guide: string
}

interface LayerState {
  layer: Layer
  canvas: HTMLCanvasElement
  name: string
  visible: boolean
  opacity: number
  blend: BlendMode
  locked: boolean
  scene: LayerScene | null
}

interface DocState {
  width: number
  height: number
  activeId: string
  layers: LayerState[]
  selection: Selection | null
}

type Listener = () => void

export const ZOOM_STEPS = [
  0.02, 0.03, 0.05, 0.0833, 0.125, 0.1667, 0.25, 0.3333, 0.5, 0.6667, 0.75, 1, 1.5, 2, 3, 4, 5, 6, 8, 12, 16, 24, 32, 48, 64
]

export class Editor {
  width = 1280
  height = 800
  layers: Layer[] = []
  activeId = ''
  name = 'Untitled'
  path: string | null = null
  history = new History()
  selection: Selection | null = null
  floating: Floating | null = null
  view = { zoom: 1, panX: 0, panY: 0 }
  stageW = 0
  stageH = 0
  dpr = 1
  hover: Point | null = null
  strokes = new StrokeEngine(1, 1)
  tools = new Map<ToolId, Tool>()
  tool: Tool | null = null
  /** Tool used before the current one (the picker returns to it). */
  previousToolId: ToolId | null = null
  /** Live filter preview set by adjustment dialogs; transforms the active layer copy. */
  filterPreview: ((ctx: CanvasRenderingContext2D) => void) | null = null
  /** Where the AI last drew, for its on-canvas cursor. */
  ai = { x: 0, y: 0, label: '', visible: false, busy: false }
  /** The document's timeline settings (Motion). */
  motion: DocMotion = defaultDocMotion()
  /**
   * The moment shown on the canvas while Motion is open, in seconds; null
   * shows the artwork at rest. Tools paint in the active layer's own space,
   * so painting still lands under the cursor when the layer is moved.
   */
  animTime: number | null = null
  stageInterceptor: StageInterceptor | null = null
  /**
   * Draws the whole picture instead of the layers (the video sequence's
   * program while its view is open); returns false to draw the layers.
   */
  frameOverride: ((ctx: CanvasRenderingContext2D, t: number | null) => boolean) | null = null
  /** Called before undo/redo so open edit sessions (slider drags) are recorded first. */
  beforeHistoryMove: (() => void) | null = null
  antsOffset = 0
  theme: ThemeColors = {
    ground: '#2e2e2e', checkA: '#ffffff', checkB: '#e3e3e3', shadow: 'rgba(0,0,0,0.45)',
    handleFill: '#ffffff', handleStroke: '#1a1a1a', guide: '#8e97ff'
  }

  private source: HistorySource = 'user'
  private listeners = new Map<Topic, Set<Listener>>()
  private versions = new Map<Topic, number>()
  private viewCanvas: HTMLCanvasElement | null = null
  private viewCtx: CanvasRenderingContext2D | null = null
  private overlayCanvas: HTMLCanvasElement | null = null
  private overlayCtx: CanvasRenderingContext2D | null = null
  private comp = createCanvas(1, 1)
  private compCtx = ctx2d(this.comp)
  private tmp = createCanvas(1, 1)
  private tmpCtx = ctx2d(this.tmp)
  private backup = createCanvas(1, 1)
  private backupCtx = ctx2d(this.backup)
  private scratch = createCanvas(1, 1)
  private scratchCtx = ctx2d(this.scratch)
  private checker: CanvasPattern | null = null
  private frame = 0
  private needComp = true
  private needView = true
  private needOverlay = true
  private pointerDown = false
  private panning: { sx: number; sy: number; px: number; py: number } | null = null
  private spaceHeld = false
  private lastPointer: ToolPointer | null = null
  private antsTimer: number | null = null
  private dirtySent = false
  private intercepting = false

  // ── Events ────────────────────────────────────────────────────────────

  on(topic: Topic, cb: Listener): () => void {
    let set = this.listeners.get(topic)
    if (!set) this.listeners.set(topic, (set = new Set()))
    set.add(cb)
    return () => set!.delete(cb)
  }

  version(topic: Topic): number {
    return this.versions.get(topic) ?? 0
  }

  emit(...topics: Topic[]): void {
    for (const t of topics) {
      this.versions.set(t, (this.versions.get(t) ?? 0) + 1)
      this.listeners.get(t)?.forEach((cb) => cb())
    }
  }

  // ── Setup ─────────────────────────────────────────────────────────────

  attach(view: HTMLCanvasElement, overlay: HTMLCanvasElement): void {
    this.viewCanvas = view
    this.viewCtx = ctx2d(view)
    this.overlayCanvas = overlay
    this.overlayCtx = ctx2d(overlay)
    this.checker = null
    this.invalidate()
  }

  resizeStage(w: number, h: number, dpr: number): void {
    const first = this.stageW === 0
    this.stageW = w
    this.stageH = h
    this.dpr = dpr
    for (const c of [this.viewCanvas, this.overlayCanvas]) {
      if (!c) continue
      c.width = Math.round(w * dpr)
      c.height = Math.round(h * dpr)
    }
    if (first) this.fitToWindow()
    this.invalidate()
    this.emit('view')
  }

  setTheme(colors: ThemeColors): void {
    this.theme = colors
    this.checker = null
    this.invalidate()
  }

  registerTool(tool: Tool): void {
    this.tools.set(tool.id, tool)
  }

  setTool(id: ToolId): void {
    const next = this.tools.get(id)
    if (!next || next === this.tool) {
      if (ui().tool !== id) ui().setTool(id)
      return
    }
    this.tool?.deactivate?.()
    if (this.floating && id !== 'select') this.commitFloating()
    this.previousToolId = this.tool?.id ?? null
    this.tool = next
    next.activate?.()
    if (ui().tool !== id) ui().setTool(id)
    this.updateCursor()
    this.invalidate()
    this.emit('tool')
  }

  /** Commits whatever the current tool or floating selection is holding. */
  commitPending(): void {
    this.tool?.commit?.()
    if (this.floating) this.commitFloating()
  }

  // ── Document ──────────────────────────────────────────────────────────

  get activeLayer(): Layer {
    return this.layers.find((l) => l.id === this.activeId) ?? this.layers[this.layers.length - 1]
  }

  layerById(id: string): Layer | undefined {
    return this.layers.find((l) => l.id === id)
  }

  newDocument(width: number, height: number, background: RGBA | null, name = 'Untitled'): void {
    this.tool?.cancel?.()
    this.floating = null
    this.width = Math.round(width)
    this.height = Math.round(height)
    const bg = new Layer(this.width, this.height, 'Background')
    if (background && background.a > 0) {
      bg.ctx.fillStyle = toCss(background)
      bg.ctx.fillRect(0, 0, this.width, this.height)
      bg.paper = background.a >= 1
    }
    this.replaceDocument([bg], name, null)
  }

  /** Installs a new set of layers as a fresh document (open, new). */
  replaceDocument(layers: Layer[], name: string, path: string | null): void {
    for (const l of this.layers) l.scene?.dispose()
    this.width = layers[0]?.width ?? this.width
    this.height = layers[0]?.height ?? this.height
    this.layers = layers
    this.activeId = layers[layers.length - 1].id
    this.name = name
    this.path = path
    this.selection = null
    this.floating = null
    this.history.clear()
    this.motion = defaultDocMotion()
    if (this.animTime !== null) this.animTime = 0
    this.resizeBuffers()
    this.fitToWindow()
    this.syncDirty()
    this.emit('doc', 'layers', 'selection', 'history', 'floating', 'motion')
  }

  private resizeBuffers(): void {
    for (const c of [this.comp, this.tmp, this.backup, this.scratch]) {
      c.width = this.width
      c.height = this.height
    }
    this.strokes.resize(this.width, this.height)
    this.invalidate()
  }

  setDocInfo(name: string, path: string | null): void {
    this.name = name
    this.path = path
    this.emit('doc')
  }

  markSaved(): void {
    this.history.markSaved()
    this.syncDirty()
    this.emit('history', 'doc')
  }

  get dirty(): boolean {
    return this.history.isDirty
  }

  private syncDirty(): void {
    const d = this.history.isDirty
    if (d !== this.dirtySent) {
      this.dirtySent = d
      window.sxpaint?.setDirty(d)
    }
  }

  // ── History helpers ───────────────────────────────────────────────────

  /** Runs `fn` with history entries attributed to the AI. */
  async asAi<T>(fn: () => T | Promise<T>): Promise<T> {
    const prev = this.source
    this.source = 'ai'
    try {
      return await fn()
    } finally {
      this.source = prev
    }
  }

  get historySource(): HistorySource {
    return this.source
  }

  pushHistory(entry: Omit<HistoryEntry, 'source' | 'time'> & { source?: HistorySource }): void {
    this.history.push({ ...entry, source: entry.source ?? this.source, time: Date.now() })
    this.syncDirty()
    this.emit('history')
  }

  /** Runs `fn` and makes everything it pushed to the history one undo step. */
  async bundle<T>(label: string, fn: () => T | Promise<T>): Promise<T> {
    // Layer property changes wait a moment to merge; settle them so they land on the right side of the bundle.
    if (this.propBefore) this.flushLayerProps(this.propLabel)
    const from = this.history.index
    try {
      return await fn()
    } finally {
      if (this.propBefore) this.flushLayerProps(this.propLabel)
      this.history.squash(from, label)
      this.emit('history')
    }
  }

  undo(): void {
    if (this.tool?.cancel?.()) return
    if (this.floating) {
      this.cancelFloating()
      return
    }
    this.beforeHistoryMove?.()
    if (this.history.undo()) this.afterHistoryMove()
  }

  redo(): void {
    this.commitPending()
    this.beforeHistoryMove?.()
    if (this.history.redo()) this.afterHistoryMove()
  }

  jumpHistory(count: number): void {
    this.commitPending()
    this.beforeHistoryMove?.()
    this.history.jumpTo(count)
    this.afterHistoryMove()
  }

  private afterHistoryMove(): void {
    this.syncDirty()
    this.invalidate()
    this.emit('history', 'layers', 'motion')
  }

  /**
   * Edits a layer's pixels with undo. `draw` paints on the layer (or on a
   * copy clipped to the selection) and may return the touched rectangle.
   */
  editPixels(
    label: string,
    draw: (ctx: CanvasRenderingContext2D, layer: Layer) => Rect | null | void,
    opts: { layer?: Layer; clip?: boolean } = {}
  ): boolean {
    const layer = opts.layer ?? this.activeLayer
    if (!this.canPaint(layer)) return false
    const clip = opts.clip !== false && this.selection ? this.selection : null
    this.backupCtx.clearRect(0, 0, this.width, this.height)
    this.backupCtx.drawImage(layer.canvas, 0, 0)

    let touched: Rect | null | void
    if (clip) {
      const t = this.tmpCtx
      t.save()
      t.clearRect(0, 0, this.width, this.height)
      t.drawImage(layer.canvas, 0, 0)
      touched = draw(t, layer)
      t.globalCompositeOperation = 'destination-in'
      t.drawImage(clip.mask, 0, 0)
      t.restore()
      const c = layer.ctx
      c.save()
      c.globalCompositeOperation = 'destination-out'
      c.drawImage(clip.mask, 0, 0)
      c.globalCompositeOperation = 'source-over'
      c.drawImage(this.tmp, 0, 0)
      c.restore()
      touched = touched ? intersectRect(touched, clip.bounds) : clip.bounds
    } else {
      layer.ctx.save()
      touched = draw(layer.ctx, layer)
      layer.ctx.restore()
    }
    const rect = pixelRect(touched ?? { x: 0, y: 0, w: this.width, h: this.height }, this.width, this.height, 1)
    if (!rect) return false
    const before = this.backupCtx.getImageData(rect.x, rect.y, rect.w, rect.h)
    layer.touch()
    this.pushHistory(pixelPatch(label, layer, rect, before, this.source, () => this.layerPixelsChanged()))
    this.layerPixelsChanged()
    return true
  }

  canPaint(layer: Layer, quiet = false): boolean {
    if (layer.locked) {
      if (!quiet) ui().toast(`"${layer.name}" is locked. Unlock it in the Layers panel to paint.`)
      return false
    }
    if (layer.kind === '3d') {
      if (!quiet) ui().toast('This is a 3D layer. Pick a 2D layer to paint, or use Make 2D in the 3D panel.')
      return false
    }
    if (layer.generator) {
      if (!quiet) ui().toast('This is an animated background layer; it redraws itself. Paint on another layer, or use Make 2D in the Effects panel.')
      return false
    }
    if (!layer.visible) {
      if (!quiet) ui().toast(`"${layer.name}" is hidden. Show it to paint on it.`)
      return false
    }
    return true
  }

  layerPixelsChanged(): void {
    this.invalidate()
    this.emit('layers')
  }

  private captureState(): DocState {
    return {
      width: this.width,
      height: this.height,
      activeId: this.activeId,
      selection: this.selection,
      layers: this.layers.map((layer) => ({
        layer,
        canvas: layer.canvas,
        name: layer.name,
        visible: layer.visible,
        opacity: layer.opacity,
        blend: layer.blend,
        locked: layer.locked,
        scene: layer.scene
      }))
    }
  }

  private restoreState(s: DocState): void {
    const sizeChanged = s.width !== this.width || s.height !== this.height
    this.width = s.width
    this.height = s.height
    this.layers = s.layers.map((ls) => {
      const l = ls.layer
      if (l.canvas !== ls.canvas) l.replaceCanvas(ls.canvas)
      l.name = ls.name
      l.visible = ls.visible
      l.opacity = ls.opacity
      l.blend = ls.blend
      l.locked = ls.locked
      l.scene = ls.scene
      if (l.scene) {
        l.scene.resize(s.width, s.height)
        l.scene.render()
      }
      l.touch()
      return l
    })
    this.activeId = s.activeId
    this.selection = s.selection
    if (sizeChanged) {
      this.resizeBuffers()
      this.emit('doc')
    }
    this.emit('selection')
  }

  /**
   * Records a structural change (layers added/removed/resized, canvas size).
   * `fn` must replace layer canvases rather than draw into them in place.
   */
  structural(label: string, fn: () => void): void {
    this.commitPending()
    const before = this.captureState()
    fn()
    const after = this.captureState()
    const fresh = after.layers.filter((ls) => !before.layers.some((b) => b.canvas === ls.canvas))
    const bytes = fresh.reduce((n, ls) => n + ls.canvas.width * ls.canvas.height * 4, 0)
    this.pushHistory({
      label,
      bytes,
      undo: () => this.restoreState(before),
      redo: () => this.restoreState(after)
    })
    if (after.width !== before.width || after.height !== before.height) {
      this.resizeBuffers()
      this.emit('doc')
    }
    this.invalidate()
    this.emit('layers', 'selection')
  }

  // ── Layers ────────────────────────────────────────────────────────────

  setActiveLayer(id: string): void {
    if (id === this.activeId || !this.layerById(id)) return
    this.commitPending()
    this.activeId = id
    this.emit('layers')
    this.invalidate()
  }

  addLayer(opts: { name?: string; kind?: LayerKind; scene?: (layer: Layer) => LayerScene; init?: (layer: Layer) => void } = {}): Layer {
    const kind = opts.kind ?? 'raster'
    const count = this.layers.filter((l) => l.kind === kind).length + 1
    const layer = new Layer(this.width, this.height, opts.name ?? (kind === '3d' ? `3D layer ${count}` : `Layer ${count}`), kind)
    if (opts.scene) layer.scene = opts.scene(layer)
    opts.init?.(layer)
    this.structural(kind === '3d' ? 'New 3D layer' : 'New layer', () => {
      const idx = this.layers.indexOf(this.activeLayer)
      this.layers.splice(idx + 1, 0, layer)
      this.activeId = layer.id
    })
    return layer
  }

  deleteLayer(id = this.activeId): void {
    if (this.layers.length <= 1) {
      ui().toast('An image needs at least one layer.')
      return
    }
    const idx = this.layers.findIndex((l) => l.id === id)
    if (idx < 0) return
    this.structural('Delete layer', () => {
      this.layers.splice(idx, 1)
      if (this.activeId === id) this.activeId = this.layers[Math.max(0, idx - 1)].id
    })
  }

  duplicateLayer(id = this.activeId): void {
    const src = this.layerById(id)
    if (!src) return
    const copy = new Layer(this.width, this.height, `${src.name} copy`, src.kind)
    copy.ctx.drawImage(src.canvas, 0, 0)
    copy.opacity = src.opacity
    copy.blend = src.blend
    copy.fx = cloneFx(src.fx).map((f) => ({ ...f, id: newId('lfx') }))
    copy.clip = src.clip
    copy.matte = src.matte ? { ...src.matte } : null
    copy.generator = cloneGenerator(src.generator)
    copy.motion = cloneMotion(src.motion)
    // Keyframed effect settings follow the effects to their new ids.
    if (copy.motion) {
      src.fx.forEach((f, i) => {
        for (const k of Object.keys(copy.motion!.tracks)) {
          if (k.startsWith(`fx:${f.id}:`)) {
            copy.motion!.tracks[k.replace(`fx:${f.id}:`, `fx:${copy.fx[i].id}:`)] = copy.motion!.tracks[k]
            delete copy.motion!.tracks[k]
          }
        }
      })
    }
    copy.scene = src.scene ? src.scene.clone(copy) : null
    copy.scene?.render()
    this.structural('Duplicate layer', () => {
      this.layers.splice(this.layers.indexOf(src) + 1, 0, copy)
      this.activeId = copy.id
    })
  }

  moveLayer(id: string, toIndex: number): void {
    const from = this.layers.findIndex((l) => l.id === id)
    const to = clamp(toIndex, 0, this.layers.length - 1)
    if (from < 0 || from === to) return
    this.structural('Reorder layers', () => {
      const [l] = this.layers.splice(from, 1)
      this.layers.splice(to, 0, l)
    })
  }

  mergeDown(id = this.activeId): void {
    const idx = this.layers.findIndex((l) => l.id === id)
    if (idx <= 0) {
      ui().toast('There is no layer below to merge into.')
      return
    }
    const top = this.layers[idx], below = this.layers[idx - 1]
    if (below.kind === '3d') {
      ui().toast('Layers can only be merged into a 2D layer. Use Make 2D on the 3D layer first.')
      return
    }
    top.scene?.settle?.()
    this.structural('Merge down', () => {
      const merged = cloneCanvas(below.canvas)
      const c = ctx2d(merged)
      if (top.visible) {
        // Effects, generators and mattes are baked into the merged pixels.
        let img = hasLook(top) ? renderLayerAlone(top, this.layers, null, this.motion) : top.canvas
        if (top.clip) {
          const clipped = cloneCanvas(img)
          const cc = ctx2d(clipped)
          cc.globalCompositeOperation = 'destination-in'
          cc.drawImage(below.canvas, 0, 0)
          img = clipped
        }
        c.globalAlpha = top.opacity
        c.globalCompositeOperation = top.blend
        c.drawImage(img, 0, 0)
      }
      below.replaceCanvas(merged)
      this.layers.splice(idx, 1)
      this.activeId = below.id
    })
  }

  flatten(): void {
    if (this.layers.length === 1 && this.layers[0].kind === 'raster') return
    this.structural('Flatten image', () => {
      const flat = new Layer(this.width, this.height, 'Background')
      flat.ctx.drawImage(this.flattened(), 0, 0)
      flat.paper = this.layers[0]?.paper ?? false
      this.layers = [flat]
      this.activeId = flat.id
    })
  }

  /** Converts a 3D layer into a plain 2D layer holding its current render. */
  rasterizeLayer(id = this.activeId): void {
    const layer = this.layerById(id)
    if (!layer || layer.kind !== '3d') return
    layer.scene?.settle?.()
    this.structural('Make 2D', () => {
      const flat = new Layer(this.width, this.height, layer.name.replace(/^3D /, ''))
      flat.ctx.drawImage(layer.canvas, 0, 0)
      flat.opacity = layer.opacity
      flat.blend = layer.blend
      flat.visible = layer.visible
      flat.fx = cloneFx(layer.fx)
      flat.clip = layer.clip
      flat.matte = layer.matte ? { ...layer.matte } : null
      // The 3D turntable and 3D keyframes need a scene; every other part of the animation carries over.
      const motion = cloneMotion(layer.motion)
      if (motion) {
        motion.effects = motion.effects.filter((e) => e.type !== 'turntable')
        for (const k of Object.keys(motion.tracks)) if (/^(obj|scene|shape|geo):/.test(k)) delete motion.tracks[k]
        for (const k of Object.keys(motion.drivers ?? {})) if (/^(obj|scene|shape|geo):/.test(k)) delete motion.drivers![k]
        delete motion.strips
        delete motion.objPaths
      }
      flat.motion = motion
      this.layers[this.layers.indexOf(layer)] = flat
      this.activeId = flat.id
    })
  }

  private propTimer: number | null = null
  private propBefore: { layer: Layer; state: Partial<Layer> } | null = null

  /**
   * Changes layer properties. Rapid changes to the same layer (dragging the
   * opacity slider) collapse into one history entry.
   */
  setLayerProps(
    id: string,
    patch: Partial<Pick<Layer, 'name' | 'visible' | 'opacity' | 'blend' | 'locked'>>,
    label = 'Layer properties'
  ): void {
    const layer = this.layerById(id)
    if (!layer) return
    const keys = Object.keys(patch) as (keyof typeof patch)[]
    if (!this.propBefore || this.propBefore.layer !== layer) {
      this.flushLayerProps(label)
      const state: Partial<Layer> = {}
      for (const k of keys) (state as Record<string, unknown>)[k] = layer[k]
      this.propBefore = { layer, state }
    } else {
      for (const k of keys) {
        if (!(k in this.propBefore.state)) (this.propBefore.state as Record<string, unknown>)[k] = layer[k]
      }
    }
    Object.assign(layer, patch)
    this.propLabel = label
    if (this.propTimer) clearTimeout(this.propTimer)
    this.propTimer = window.setTimeout(() => this.flushLayerProps(label), 400)
    this.invalidate()
    this.emit('layers')
  }

  private propLabel = 'Layer properties'

  private flushLayerProps(label: string): void {
    if (this.propTimer) clearTimeout(this.propTimer)
    this.propTimer = null
    const pb = this.propBefore
    this.propBefore = null
    if (!pb) return
    const layer = pb.layer
    const before = pb.state
    const after: Partial<Layer> = {}
    for (const k of Object.keys(before)) (after as Record<string, unknown>)[k] = layer[k as keyof Layer]
    if (Object.keys(before).every((k) => before[k as keyof Layer] === after[k as keyof Layer])) return
    const apply = (s: Partial<Layer>): void => {
      Object.assign(layer, s)
      this.invalidate()
      this.emit('layers')
    }
    this.pushHistory({ label, bytes: 64, undo: () => apply(before), redo: () => apply(after) })
  }

  // ── Selection ─────────────────────────────────────────────────────────

  setSelection(sel: Selection | null, op: SelectionOp = 'replace'): void {
    if (this.floating) this.commitFloating()
    let next = sel
    if (sel && this.selection && op !== 'replace') next = this.selection.combine(sel, op)
    else if (!sel && op === 'subtract') next = this.selection
    this.selection = next
    this.updateAntsTimer()
    this.invalidate()
    this.emit('selection')
  }

  selectAll(): void {
    this.commitPending()
    this.setSelection(Selection.all(this.width, this.height))
  }

  deselect(): void {
    this.commitPending()
    this.setSelection(null)
  }

  invertSelection(): void {
    this.commitPending()
    this.setSelection(this.selection ? this.selection.invert() : Selection.all(this.width, this.height))
  }

  deleteSelection(): void {
    if (this.floating) {
      this.discardFloating()
      return
    }
    const sel = this.selection
    if (!sel) return
    this.editPixels('Delete selection', (ctx, layer) => {
      this.clearArea(ctx, layer, sel)
      return sel.bounds
    }, { clip: false })
  }

  /**
   * Empties the selected area. The bottom layer behaves like paper when it's
   * opaque there (as in Paint): the hole shows the secondary color.
   */
  private clearArea(ctx: CanvasRenderingContext2D, layer: Layer, sel: Selection): void {
    const paper = layer.paper
    ctx.save()
    ctx.globalCompositeOperation = 'destination-out'
    ctx.drawImage(sel.mask, 0, 0)
    if (paper) {
      const fill = createCanvas(sel.bounds.w, sel.bounds.h)
      const fc = ctx2d(fill)
      fc.fillStyle = toCss({ ...ui().secondary, a: 1 })
      fc.fillRect(0, 0, fill.width, fill.height)
      fc.globalCompositeOperation = 'destination-in'
      fc.drawImage(sel.mask, -sel.bounds.x, -sel.bounds.y)
      ctx.globalCompositeOperation = 'source-over'
      ctx.drawImage(fill, sel.bounds.x, sel.bounds.y)
    }
    ctx.restore()
  }

  /** Pixels of the active layer inside the selection (or the whole layer). */
  copyPixels(): { canvas: HTMLCanvasElement; rect: Rect } | null {
    if (this.floating) {
      return { canvas: cloneCanvas(this.floating.canvas), rect: boxBounds(this.floating.box) }
    }
    const layer = this.activeLayer
    const rect = this.selection?.bounds ?? { x: 0, y: 0, w: this.width, h: this.height }
    const out = createCanvas(rect.w, rect.h)
    const c = ctx2d(out)
    c.drawImage(layer.canvas, -rect.x, -rect.y)
    if (this.selection) {
      c.globalCompositeOperation = 'destination-in'
      c.drawImage(this.selection.mask, -rect.x, -rect.y)
    }
    return { canvas: out, rect }
  }

  cropToSelection(): void {
    const sel = this.selection
    if (!sel) {
      ui().toast('Select an area first, then crop to it.')
      return
    }
    this.cropTo(sel.bounds, 'Crop to selection')
  }

  cropTo(r: Rect, label = 'Crop'): void {
    const rect = pixelRect(r, this.width, this.height)
    if (!rect) return
    this.structural(label, () => {
      for (const l of this.layers) {
        const c = createCanvas(rect.w, rect.h)
        ctx2d(c).drawImage(l.canvas, -rect.x, -rect.y)
        l.replaceCanvas(c)
      }
      this.width = rect.w
      this.height = rect.h
      this.transformScenes({ map: (x, y) => ({ x: x - rect.x, y: y - rect.y }) })
      for (const l of this.layers) {
        l.scene?.resize(rect.w, rect.h)
        l.scene?.render()
      }
      this.selection = null
    })
    this.fitToWindow()
  }

  /** Resizes the canvas without scaling content. `anchor` is 0..1 on each axis. */
  resizeCanvas(w: number, h: number, anchor: Point = { x: 0, y: 0 }, fill: RGBA | null = null, label = 'Canvas size'): void {
    w = Math.round(clamp(w, 1, 16384))
    h = Math.round(clamp(h, 1, 16384))
    const dx = Math.round((w - this.width) * anchor.x)
    const dy = Math.round((h - this.height) * anchor.y)
    this.structural(label, () => {
      this.layers.forEach((l, i) => {
        const c = createCanvas(w, h)
        const cx = ctx2d(c)
        if (i === 0 && fill && l.kind === 'raster') {
          cx.fillStyle = toCss(fill)
          cx.fillRect(0, 0, w, h)
        }
        if (l.kind === 'raster') cx.drawImage(l.canvas, dx, dy)
        l.replaceCanvas(c)
      })
      this.width = w
      this.height = h
      this.transformScenes({ map: (x, y) => ({ x: x + dx, y: y + dy }) })
      for (const l of this.layers) {
        l.scene?.resize(w, h)
        l.scene?.render()
      }
      this.selection = null
    })
    this.fitToWindow()
  }

  /** Scales the whole image, optionally skewing it (degrees). */
  resizeImage(w: number, h: number, skewX = 0, skewY = 0, label = 'Resize image'): void {
    w = Math.round(clamp(w, 1, 16384))
    h = Math.round(clamp(h, 1, 16384))
    const tx = Math.tan((skewX * Math.PI) / 180), ty = Math.tan((skewY * Math.PI) / 180)
    // Skew grows the canvas so nothing is cut off, as in Paint.
    const outW = Math.round(w + Math.abs(tx) * h), outH = Math.round(h + Math.abs(ty) * w)
    const sx = w / this.width, sy = h / this.height
    const ox = tx < 0 ? -tx * h : 0, oy = ty < 0 ? -ty * w : 0
    this.structural(label, () => {
      for (const l of this.layers) {
        const c = createCanvas(outW, outH)
        const cx = ctx2d(c)
        if (l.kind === 'raster') {
          cx.imageSmoothingQuality = 'high'
          cx.setTransform(1, ty, tx, 1, tx < 0 ? -tx * h : 0, ty < 0 ? -ty * w : 0)
          cx.drawImage(l.canvas, 0, 0, w, h)
        }
        l.replaceCanvas(c)
      }
      this.width = outW
      this.height = outH
      this.transformScenes({
        map: (x, y) => ({ x: x * sx + tx * y * sy + ox, y: ty * x * sx + y * sy + oy }),
        scaleX: sx,
        scaleY: sy
      })
      for (const l of this.layers) {
        l.scene?.resize(outW, outH)
        l.scene?.render()
      }
      this.selection = null
    })
    this.fitToWindow()
  }

  /** Rotates or flips the whole image. */
  rotateImage(kind: 'cw' | 'ccw' | '180' | 'flip-h' | 'flip-v'): void {
    if (this.floating) {
      const b = this.floating.box
      if (kind === 'flip-h') this.floating.box = { ...b, w: -b.w }
      else if (kind === 'flip-v') this.floating.box = { ...b, h: -b.h }
      else this.floating.box = { ...b, angle: b.angle + (kind === 'cw' ? Math.PI / 2 : kind === 'ccw' ? -Math.PI / 2 : Math.PI) }
      this.invalidate()
      this.emit('floating')
      return
    }
    if (this.selection && kind !== '180' && !this.isFullSelection()) {
      this.liftSelection('Rotate selection')
      this.rotateImage(kind)
      return
    }
    const swap = kind === 'cw' || kind === 'ccw'
    const w = swap ? this.height : this.width, h = swap ? this.width : this.height
    const labels = { cw: 'Rotate right', ccw: 'Rotate left', '180': 'Rotate 180°', 'flip-h': 'Flip horizontal', 'flip-v': 'Flip vertical' }
    const W = this.width, H = this.height
    const sceneMoves: Record<typeof kind, Partial<SceneTransform> & Pick<SceneTransform, 'map'>> = {
      cw: { map: (x, y) => ({ x: H - y, y: x }), turn: Math.PI / 2 },
      ccw: { map: (x, y) => ({ x: y, y: W - x }), turn: -Math.PI / 2 },
      '180': { map: (x, y) => ({ x: W - x, y: H - y }), turn: Math.PI },
      'flip-h': { map: (x, y) => ({ x: W - x, y }), mirrorX: true },
      'flip-v': { map: (x, y) => ({ x, y: H - y }), mirrorY: true }
    }
    this.structural(labels[kind], () => {
      for (const l of this.layers) {
        const c = createCanvas(w, h)
        const cx = ctx2d(c)
        if (l.kind === 'raster') {
          cx.translate(w / 2, h / 2)
          if (kind === 'cw') cx.rotate(Math.PI / 2)
          if (kind === 'ccw') cx.rotate(-Math.PI / 2)
          if (kind === '180') cx.rotate(Math.PI)
          if (kind === 'flip-h') cx.scale(-1, 1)
          if (kind === 'flip-v') cx.scale(1, -1)
          cx.drawImage(l.canvas, -this.width / 2, -this.height / 2)
        }
        l.replaceCanvas(c)
      }
      this.width = w
      this.height = h
      this.transformScenes(sceneMoves[kind])
      for (const l of this.layers) {
        l.scene?.resize(w, h)
        l.scene?.render()
      }
      this.selection = null
    })
    if (swap) this.fitToWindow()
  }

  /** Swaps every 3D scene for a moved copy (the originals stay in history). */
  private transformScenes(t: Partial<SceneTransform> & Pick<SceneTransform, 'map'>): void {
    const full: SceneTransform = { scaleX: 1, scaleY: 1, turn: 0, mirrorX: false, mirrorY: false, ...t }
    for (const l of this.layers) if (l.scene) l.scene = l.scene.transformed(full)
  }

  private isFullSelection(): boolean {
    const b = this.selection?.bounds
    return !!b && b.x === 0 && b.y === 0 && b.w === this.width && b.h === this.height
  }

  // ── Floating content (paste, lifted selections, stickers) ─────────────

  /** Cuts the selected pixels of the active layer into a movable floating image. */
  liftSelection(label = 'Move selection'): boolean {
    const sel = this.selection
    const layer = this.activeLayer
    if (!sel || !this.canPaint(layer)) return false
    const r = sel.bounds
    const piece = createCanvas(r.w, r.h)
    const pc = ctx2d(piece)
    pc.drawImage(layer.canvas, -r.x, -r.y)
    pc.globalCompositeOperation = 'destination-in'
    pc.drawImage(sel.mask, -r.x, -r.y)
    if (ui().options.select.transparent) knockOut(piece, ui().secondary)
    const backup = cloneCanvas(layer.canvas)
    this.clearArea(layer.ctx, layer, sel)
    layer.touch()
    this.floating = { canvas: piece, box: boxFromRect(r.x, r.y, r.w, r.h), layer, label, source: this.source, backup, liftedFrom: r }
    this.selection = null
    this.updateAntsTimer()
    this.invalidate()
    this.emit('floating', 'selection', 'layers')
    return true
  }

  /** Places an image as floating content on the active layer. */
  placeFloating(canvas: HTMLCanvasElement, at: Point | null, label = 'Paste'): boolean {
    this.commitPending()
    let layer = this.activeLayer
    if (layer.kind === '3d' || layer.locked || !layer.visible) {
      layer = this.addLayer({ name: label })
    }
    if (ui().options.select.transparent) knockOut(canvas, ui().secondary)
    const pos = at ?? this.visibleTopLeft()
    this.floating = {
      canvas,
      box: boxFromRect(Math.round(pos.x), Math.round(pos.y), canvas.width, canvas.height),
      layer,
      label,
      source: this.source,
      backup: null,
      liftedFrom: null
    }
    this.selection = null
    if (this.tool?.id !== 'select') this.setTool('select')
    this.updateAntsTimer()
    this.invalidate()
    this.emit('floating', 'selection')
    return true
  }

  setFloatingBox(box: Box): void {
    if (!this.floating) return
    this.floating.box = box
    this.invalidate()
    this.emit('floating')
  }

  /** Places floating content onto its layer (one undo step, nothing stays selected). */
  commitFloating(): void {
    const f = this.floating
    if (!f) return
    this.floating = null
    const layer = f.layer
    const before = f.backup ?? cloneCanvas(layer.canvas)
    drawFloating(layer.ctx, f)
    layer.touch()
    const placed = boxBounds(f.box)
    const rect = pixelRect(unionRect(f.liftedFrom, placed)!, this.width, this.height, 2)
    if (rect) {
      const beforeData = ctx2d(before).getImageData(rect.x, rect.y, rect.w, rect.h)
      this.pushHistory(pixelPatch(f.label, layer, rect, beforeData, f.source, () => this.layerPixelsChanged()))
      this.selection = null
    }
    this.updateAntsTimer()
    this.invalidate()
    this.emit('floating', 'selection', 'layers')
  }

  /** Puts lifted pixels back where they came from. */
  cancelFloating(): void {
    const f = this.floating
    if (!f) return
    this.floating = null
    if (f.backup) {
      f.layer.ctx.clearRect(0, 0, this.width, this.height)
      f.layer.ctx.drawImage(f.backup, 0, 0)
      f.layer.touch()
      if (f.liftedFrom) this.selection = Selection.rect(this.width, this.height, f.liftedFrom)
    }
    this.updateAntsTimer()
    this.invalidate()
    this.emit('floating', 'selection', 'layers')
  }

  /** Deletes floating content; lifted pixels stay removed (an undoable delete). */
  discardFloating(): void {
    const f = this.floating
    if (!f) return
    this.floating = null
    if (f.backup && f.liftedFrom) {
      const r = pixelRect(f.liftedFrom, this.width, this.height)!
      const before = ctx2d(f.backup).getImageData(r.x, r.y, r.w, r.h)
      this.pushHistory(pixelPatch('Delete selection', f.layer, r, before, f.source, () => this.layerPixelsChanged()))
    }
    this.updateAntsTimer()
    this.invalidate()
    this.emit('floating', 'selection', 'layers')
  }

  private visibleTopLeft(): Point {
    const p = this.screenToDoc(0, 0)
    return { x: clamp(p.x, 0, Math.max(0, this.width - 1)), y: clamp(p.y, 0, Math.max(0, this.height - 1)) }
  }

  // ── Sampling & export ─────────────────────────────────────────────────

  /** All visible layers composited (without previews). */
  flattened(background: RGBA | null = null): HTMLCanvasElement {
    // 3D layers may still show a quick preview: finish their renders first.
    for (const l of this.layers) l.scene?.settle?.()
    const out = createCanvas(this.width, this.height)
    const c = ctx2d(out)
    if (background) {
      c.fillStyle = toCss(background)
      c.fillRect(0, 0, this.width, this.height)
    }
    composeLayers(c, this.layers, this.width, this.height, { t: null, doc: this.motion })
    if (this.floating) {
      c.globalAlpha = 1
      c.globalCompositeOperation = 'source-over'
      drawFloating(c, this.floating)
    }
    return out
  }

  sampleColor(x: number, y: number, allLayers: boolean): RGBA | null {
    const px = Math.floor(x), py = Math.floor(y)
    if (px < 0 || py < 0 || px >= this.width || py >= this.height) return null
    const src = allLayers ? this.flattened() : this.activeLayer.canvas
    const d = ctx2d(src, true).getImageData(px, py, 1, 1).data
    return { r: d[0], g: d[1], b: d[2], a: +(d[3] / 255).toFixed(3) }
  }

  /** Reads a pixel from the last on-screen composite (cheap; for hover readouts). */
  peekColor(x: number, y: number): RGBA | null {
    const px = Math.floor(x), py = Math.floor(y)
    if (px < 0 || py < 0 || px >= this.width || py >= this.height) return null
    const d = this.compCtx.getImageData(px, py, 1, 1).data
    return { r: d[0], g: d[1], b: d[2], a: +(d[3] / 255).toFixed(3) }
  }

  /**
   * Draws onto a preview context, clipped to the selection if there is one.
   * Tools use this so previews match what `editPixels` will commit.
   */
  paintClipped(ctx: CanvasRenderingContext2D, draw: (c: CanvasRenderingContext2D) => void): void {
    const sel = this.selection
    if (!sel) {
      ctx.save()
      draw(ctx)
      ctx.restore()
      return
    }
    const s = this.scratchCtx
    s.save()
    s.clearRect(0, 0, this.width, this.height)
    draw(s)
    s.restore()
    s.save()
    s.globalCompositeOperation = 'destination-in'
    s.drawImage(sel.mask, 0, 0)
    s.restore()
    ctx.save()
    ctx.drawImage(this.scratch, 0, 0)
    ctx.restore()
  }

  // ── View ──────────────────────────────────────────────────────────────

  screenToDoc(sx: number, sy: number): Point {
    return { x: (sx - this.view.panX) / this.view.zoom, y: (sy - this.view.panY) / this.view.zoom }
  }

  docToScreen(x: number, y: number): Point {
    return { x: x * this.view.zoom + this.view.panX, y: y * this.view.zoom + this.view.panY }
  }

  setZoom(zoom: number, anchor?: Point): void {
    const z = clamp(zoom, 0.02, 64)
    const a = anchor ?? { x: this.stageW / 2, y: this.stageH / 2 }
    const d = this.screenToDoc(a.x, a.y)
    this.view.zoom = z
    this.view.panX = a.x - d.x * z
    this.view.panY = a.y - d.y * z
    this.clampPan()
    this.invalidate(false)
    this.emit('view')
  }

  zoomStep(dir: 1 | -1, anchor?: Point): void {
    const z = this.view.zoom
    const next = dir > 0 ? ZOOM_STEPS.find((s) => s > z * 1.001) : [...ZOOM_STEPS].reverse().find((s) => s < z * 0.999)
    this.setZoom(next ?? z, anchor)
  }

  fitToWindow(): void {
    if (!this.stageW || !this.stageH) return
    const pad = 48
    const z = Math.min((this.stageW - pad * 2) / this.width, (this.stageH - pad * 2) / this.height, 1)
    this.view.zoom = Math.max(0.02, z)
    this.centerView()
  }

  actualSize(): void {
    this.view.zoom = 1
    this.centerView()
  }

  private centerView(): void {
    this.view.panX = Math.round((this.stageW - this.width * this.view.zoom) / 2)
    this.view.panY = Math.round((this.stageH - this.height * this.view.zoom) / 2)
    this.invalidate(false)
    this.emit('view')
  }

  panBy(dx: number, dy: number): void {
    this.view.panX += dx
    this.view.panY += dy
    this.clampPan()
    this.invalidate(false)
    this.emit('view')
  }

  /** Keeps at least a margin of the canvas on screen. */
  private clampPan(): void {
    const m = 64
    const w = this.width * this.view.zoom, h = this.height * this.view.zoom
    this.view.panX = clamp(this.view.panX, m - w, this.stageW - m)
    this.view.panY = clamp(this.view.panY, m - h, this.stageH - m)
  }

  // ── Motion poses ──────────────────────────────────────────────────────

  /** A layer's animated pose at the shown moment; null at rest or with Motion closed. */
  layerPose(layer: Layer): Pose | null {
    return this.animTime === null ? null : poseOf(layer, this.animTime, this.motion)
  }

  /** Layer space → document space at the shown moment, or null at rest. */
  layerMatrix(layer: Layer): DOMMatrix | null {
    const p = this.layerPose(layer)
    return p ? poseMatrix(layer, p) : null
  }

  /** Maps a document point into a layer's own pixel space at the shown moment. */
  docToLayer(layer: Layer, x: number, y: number): Point {
    const p = this.layerPose(layer)
    if (!p) return { x, y }
    if (p.tile) {
      const w = layer.width, h = layer.height
      const m0 = poseMatrix(layer, { ...p, x: 0, y: 0 })
      const q = m0.inverse().transformPoint(new DOMPoint(x - wrap(p.x, w), y - wrap(p.y, h)))
      return { x: wrap(q.x, w), y: wrap(q.y, h) }
    }
    const q = poseMatrix(layer, p).inverse().transformPoint(new DOMPoint(x, y))
    return { x: q.x, y: q.y }
  }

  // ── Input ─────────────────────────────────────────────────────────────

  /**
   * `mapped` gives coordinates in the active layer's space (what tools paint
   * in); otherwise they are plain document coordinates.
   */
  private toPointer(ev: PointerEvent | MouseEvent, rect: DOMRect, button?: number, mapped = true): ToolPointer {
    const sx = ev.clientX - rect.left, sy = ev.clientY - rect.top
    const doc = this.screenToDoc(sx, sy)
    const d = mapped && this.animTime !== null ? this.docToLayer(this.activeLayer, doc.x, doc.y) : doc
    const pe = ev as PointerEvent
    const isPen = pe.pointerType === 'pen'
    return {
      x: d.x,
      y: d.y,
      sx,
      sy,
      pressure: isPen ? (pe.pressure || 0.5) : 1,
      button: button ?? (ev.button === 2 ? 2 : 0),
      shift: ev.shiftKey,
      alt: ev.altKey,
      ctrl: ev.ctrlKey || ev.metaKey,
      pointerType: pe.pointerType ?? 'mouse',
      time: ev.timeStamp
    }
  }

  private activeButton = 0

  handlePointerDown(ev: PointerEvent): void {
    const el = ev.currentTarget as HTMLElement
    const rect = el.getBoundingClientRect()
    if (this.pointerDown) return
    if (ev.button === 1 || this.spaceHeld || this.tool?.id === 'hand') {
      this.panning = { sx: ev.clientX, sy: ev.clientY, px: this.view.panX, py: this.view.panY }
      el.setPointerCapture(ev.pointerId)
      el.style.cursor = 'grabbing'
      return
    }
    if (ev.button !== 0 && ev.button !== 2) return
    if (ev.button === 0 && this.stageInterceptor?.down(this.toPointer(ev, rect, 0, false))) {
      this.intercepting = true
      this.pointerDown = true
      this.activeButton = 0
      el.setPointerCapture(ev.pointerId)
      this.invalidateOverlay()
      return
    }
    const p = this.toPointer(ev, rect)
    // Alt-click with painting tools samples a color, like an eyedropper.
    if (p.alt && this.tool && ['brush', 'pencil', 'fill', 'gradient'].includes(this.tool.id)) {
      const c = this.sampleColor(p.x, p.y, true)
      if (c) (p.button === 2 ? ui().setSecondary : ui().setPrimary)(c)
      return
    }
    this.pointerDown = true
    this.activeButton = p.button
    el.setPointerCapture(ev.pointerId)
    this.lastPointer = p
    this.tool?.down?.(p)
    this.invalidate()
  }

  handlePointerMove(ev: PointerEvent): void {
    const el = ev.currentTarget as HTMLElement
    const rect = el.getBoundingClientRect()
    if (this.panning) {
      this.view.panX = this.panning.px + ev.clientX - this.panning.sx
      this.view.panY = this.panning.py + ev.clientY - this.panning.sy
      this.clampPan()
      this.invalidate(false)
      this.emit('view')
      return
    }
    const p = this.toPointer(ev, rect, this.activeButton)
    this.hover = this.screenToDoc(p.sx, p.sy)
    if (this.intercepting) {
      this.stageInterceptor?.move(this.toPointer(ev, rect, 0, false))
      this.needOverlay = true
      this.schedule()
      this.emit('cursor')
      return
    }
    this.lastPointer = p
    if (this.pointerDown) {
      const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : []
      if (events.length > 1) {
        for (const ce of events) this.tool?.move?.(this.toPointer(ce, rect, this.activeButton))
      } else {
        this.tool?.move?.(p)
      }
    } else {
      this.tool?.hover?.(p)
      const claimed = this.stageInterceptor?.cursor(this.toPointer(ev, rect, 0, false)) ?? null
      if (claimed) {
        if (el.style.cursor !== claimed) el.style.cursor = claimed
      } else this.updateCursor(p)
    }
    this.needOverlay = true
    this.schedule()
    this.emit('cursor')
  }

  handlePointerUp(ev: PointerEvent): void {
    const el = ev.currentTarget as HTMLElement
    if (el.hasPointerCapture(ev.pointerId)) el.releasePointerCapture(ev.pointerId)
    if (this.panning) {
      this.panning = null
      this.updateCursor()
      return
    }
    if (!this.pointerDown) return
    this.pointerDown = false
    if (this.intercepting) {
      this.intercepting = false
      this.stageInterceptor?.up(this.toPointer(ev, el.getBoundingClientRect(), 0, false))
      this.updateCursor()
      this.invalidate()
      return
    }
    const p = this.toPointer(ev, el.getBoundingClientRect(), this.activeButton)
    this.tool?.up?.(p)
    this.updateCursor(p)
    this.invalidate()
  }

  handleDoubleClick(ev: MouseEvent): void {
    const el = ev.currentTarget as HTMLElement
    this.tool?.doubleClick?.(this.toPointer(ev, el.getBoundingClientRect(), 0))
  }

  handlePointerLeave(): void {
    if (this.pointerDown) return
    this.hover = null
    this.needOverlay = true
    this.schedule()
    this.emit('cursor')
  }

  handleWheel(ev: WheelEvent): void {
    ev.preventDefault()
    const el = ev.currentTarget as HTMLElement
    const rect = el.getBoundingClientRect()
    const anchor = { x: ev.clientX - rect.left, y: ev.clientY - rect.top }
    // Ctrl+wheel always zooms the canvas; a plain wheel may belong to the tool (the 3D tool zooms its camera).
    if (!ev.ctrlKey && !ev.metaKey && !this.pointerDown && this.tool?.wheel?.(this.toPointer(ev, rect, 0), ev)) {
      this.invalidateOverlay()
      return
    }
    if (ev.ctrlKey || ev.metaKey) {
      const factor = Math.exp(-ev.deltaY * (ev.deltaMode === 1 ? 0.05 : 0.0022))
      this.setZoom(this.view.zoom * factor, anchor)
    } else if (ev.shiftKey) {
      this.panBy(-(ev.deltaY || ev.deltaX), 0)
    } else {
      this.panBy(-ev.deltaX, -ev.deltaY)
    }
  }

  setSpaceHeld(held: boolean): void {
    if (this.spaceHeld === held) return
    this.spaceHeld = held
    this.updateCursor()
  }

  get isPointerDown(): boolean {
    return this.pointerDown
  }

  updateCursor(p: ToolPointer | null = this.lastPointer): void {
    const el = this.overlayCanvas
    if (!el) return
    let cursor = 'default'
    if (this.spaceHeld || this.tool?.id === 'hand') cursor = this.panning ? 'grabbing' : 'grab'
    else if (this.tool) cursor = this.tool.cursor(p)
    if (el.style.cursor !== cursor) el.style.cursor = cursor
  }

  // ── Rendering ─────────────────────────────────────────────────────────

  /** Schedules a redraw. Pass false when only the view (zoom/pan) changed. */
  invalidate(content = true): void {
    if (content) this.needComp = true
    this.needView = true
    this.needOverlay = true
    this.schedule()
  }

  /** The 3D space draws the 3D tools' marks itself: told whenever they changed. */
  onMarks: (() => void) | null = null

  invalidateOverlay(): void {
    this.onMarks?.()
    this.needOverlay = true
    this.schedule()
  }

  private schedule(): void {
    if (this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.draw()
    })
  }

  private draw(): void {
    if (this.needComp) {
      this.composite()
      this.needComp = false
      this.needView = true
    }
    if (this.needView) {
      this.drawView()
      this.needView = false
    }
    if (this.needOverlay) {
      this.drawOverlay()
      this.needOverlay = false
    }
  }

  private hasPreview(): boolean {
    return !!(this.tool?.hasPreview?.() || this.floating || this.filterPreview)
  }

  private composite(): void {
    const c = this.compCtx
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.globalAlpha = 1
    c.globalCompositeOperation = 'source-over'
    c.clearRect(0, 0, this.width, this.height)
    if (this.frameOverride?.(c, this.animTime)) return
    const previewing = this.hasPreview()
    const active = this.activeLayer
    composeLayers(c, this.layers, this.width, this.height, {
      t: this.animTime,
      doc: this.motion,
      source: (l) => {
        const floatingHere = this.floating?.layer === l
        if (!((l === active && previewing) || floatingHere)) return null
        const tc = this.tmpCtx
        tc.save()
        tc.clearRect(0, 0, this.width, this.height)
        tc.drawImage(l.canvas, 0, 0)
        if (l === active) {
          if (this.filterPreview) this.filterPreview(tc)
          if (this.tool?.hasPreview?.()) this.tool.preview?.(tc)
        }
        if (floatingHere) drawFloating(tc, this.floating!)
        tc.restore()
        return this.tmp
      }
    })
    c.globalAlpha = 1
    c.globalCompositeOperation = 'source-over'
  }

  private checkerPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
    if (this.checker) return this.checker
    const s = 8
    const tile = createCanvas(s * 2, s * 2)
    const t = ctx2d(tile)
    t.fillStyle = this.theme.checkA
    t.fillRect(0, 0, s * 2, s * 2)
    t.fillStyle = this.theme.checkB
    t.fillRect(0, 0, s, s)
    t.fillRect(s, s, s, s)
    this.checker = ctx.createPattern(tile, 'repeat')
    return this.checker
  }

  private drawView(): void {
    const ctx = this.viewCtx
    if (!ctx) return
    const { zoom, panX, panY } = this.view
    const dpr = this.dpr
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = this.theme.ground
    ctx.fillRect(0, 0, this.stageW, this.stageH)
    const w = this.width * zoom, h = this.height * zoom

    ctx.save()
    ctx.shadowColor = this.theme.shadow
    ctx.shadowBlur = 28
    ctx.shadowOffsetY = 8
    ctx.fillStyle = this.theme.checkA
    ctx.fillRect(panX, panY, w, h)
    ctx.restore()

    const pattern = this.checkerPattern(ctx)
    if (pattern) {
      pattern.setTransform(new DOMMatrix().translate(panX, panY))
      ctx.fillStyle = pattern
      ctx.fillRect(panX, panY, w, h)
    }

    ctx.imageSmoothingEnabled = zoom < 1
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(this.comp, panX, panY, w, h)

    const s = ui()
    // Pixel grid when zoomed in far enough to see individual pixels.
    if (s.showPixelGrid && zoom >= 8) {
      this.drawGrid(ctx, 1, 'rgba(128,128,128,0.35)')
    }
    if (s.showGrid) {
      this.drawGrid(ctx, s.gridSize, 'rgba(120,120,120,0.55)')
    }
  }

  private drawGrid(ctx: CanvasRenderingContext2D, step: number, color: string): void {
    const { zoom, panX, panY } = this.view
    if (step * zoom < 4) return
    const x0 = Math.max(0, Math.floor(-panX / zoom / step) * step)
    const y0 = Math.max(0, Math.floor(-panY / zoom / step) * step)
    const x1 = Math.min(this.width, (this.stageW - panX) / zoom)
    const y1 = Math.min(this.height, (this.stageH - panY) / zoom)
    ctx.save()
    ctx.strokeStyle = color
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let x = x0; x <= x1; x += step) {
      const sx = Math.round(panX + x * zoom) + 0.5
      ctx.moveTo(sx, Math.max(panY, 0))
      ctx.lineTo(sx, Math.min(panY + this.height * zoom, this.stageH))
    }
    for (let y = y0; y <= y1; y += step) {
      const sy = Math.round(panY + y * zoom) + 0.5
      ctx.moveTo(Math.max(panX, 0), sy)
      ctx.lineTo(Math.min(panX + this.width * zoom, this.stageW), sy)
    }
    ctx.stroke()
    ctx.restore()
  }

  private drawOverlay(): void {
    const ctx = this.overlayCtx
    if (!ctx) return
    const dpr = this.dpr
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    const { zoom, panX, panY } = this.view

    // While Motion shows the active layer moved, its selection and tool
    // handles move with it (they live in the layer's own space).
    const lm = this.layerMatrix(this.activeLayer)
    if (lm) {
      const v = new DOMMatrix([zoom, 0, 0, zoom, panX, panY])
      const s = v.multiply(lm).multiply(v.inverse())
      ctx.save()
      ctx.transform(s.a, s.b, s.c, s.d, s.e, s.f)
    }

    if (this.selection) {
      ctx.save()
      ctx.translate(panX, panY)
      ctx.scale(zoom, zoom)
      ctx.lineWidth = 1 / zoom
      ctx.strokeStyle = '#fff'
      ctx.setLineDash([])
      ctx.stroke(this.selection.outline)
      ctx.strokeStyle = '#000'
      ctx.setLineDash([4 / zoom, 4 / zoom])
      ctx.lineDashOffset = -this.antsOffset / zoom
      ctx.stroke(this.selection.outline)
      ctx.restore()
    }

    this.tool?.overlay?.(ctx)
    if (lm) ctx.restore()
    this.stageInterceptor?.overlay(ctx)

    const r = this.tool?.brushRadius?.()
    if (r && this.hover && !this.panning && !this.spaceHeld && !this.intercepting) {
      const p = this.docToScreen(this.hover.x, this.hover.y)
      const rad = Math.max(1.5, r * zoom * (lm ? Math.hypot(lm.a, lm.b) : 1))
      ctx.save()
      ctx.lineWidth = 1
      ctx.strokeStyle = 'rgba(0,0,0,0.75)'
      ctx.beginPath()
      ctx.arc(p.x, p.y, rad + 0.5, 0, Math.PI * 2)
      ctx.stroke()
      ctx.strokeStyle = 'rgba(255,255,255,0.9)'
      ctx.beginPath()
      ctx.arc(p.x, p.y, Math.max(0.5, rad - 0.5), 0, Math.PI * 2)
      ctx.stroke()
      if (rad < 4) {
        ctx.strokeStyle = 'rgba(0,0,0,0.8)'
        ctx.beginPath()
        ctx.moveTo(p.x - 7, p.y); ctx.lineTo(p.x - 3, p.y)
        ctx.moveTo(p.x + 3, p.y); ctx.lineTo(p.x + 7, p.y)
        ctx.moveTo(p.x, p.y - 7); ctx.lineTo(p.x, p.y - 3)
        ctx.moveTo(p.x, p.y + 3); ctx.lineTo(p.x, p.y + 7)
        ctx.stroke()
      }
      ctx.restore()
    }
  }

  private updateAntsTimer(): void {
    const need = !!this.selection || !!this.floating
    if (need && this.antsTimer === null) {
      this.antsTimer = window.setInterval(() => {
        this.antsOffset = (this.antsOffset + 1) % 8
        this.invalidateOverlay()
      }, 110)
    } else if (!need && this.antsTimer !== null) {
      clearInterval(this.antsTimer)
      this.antsTimer = null
    }
  }

  // ── AI presence ───────────────────────────────────────────────────────

  pointAi(x: number, y: number, label: string): void {
    this.ai = { x, y, label, visible: true, busy: true }
    this.emit('ai')
  }

  aiIdle(): void {
    this.ai = { ...this.ai, busy: false }
    this.emit('ai')
  }

  hideAi(): void {
    this.ai = { ...this.ai, visible: false, busy: false }
    this.emit('ai')
  }
}

/** Draws floating content with its box transform. */
export function drawFloating(ctx: CanvasRenderingContext2D, f: Floating): void {
  const b = f.box
  ctx.save()
  ctx.translate(b.cx, b.cy)
  ctx.rotate(b.angle)
  ctx.scale(Math.sign(b.w) || 1, Math.sign(b.h) || 1)
  ctx.imageSmoothingEnabled = !(Math.abs(b.w) === f.canvas.width && Math.abs(b.h) === f.canvas.height && b.angle === 0)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(f.canvas, -Math.abs(b.w) / 2, -Math.abs(b.h) / 2, Math.abs(b.w), Math.abs(b.h))
  ctx.restore()
}

const wrap = (a: number, n: number): number => ((a % n) + n) % n

/** Paint's "transparent selection": pixels matching `color` become clear. */
export function knockOut(canvas: HTMLCanvasElement, color: RGBA): void {
  const c = ctx2d(canvas, true)
  const img = c.getImageData(0, 0, canvas.width, canvas.height)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    if (Math.abs(d[i] - color.r) < 8 && Math.abs(d[i + 1] - color.g) < 8 && Math.abs(d[i + 2] - color.b) < 8) d[i + 3] = 0
  }
  c.putImageData(img, 0, 0)
}

export const editor = new Editor()
