// One tracer of the path-traced render, driven in small pieces.
//
// The library draws a whole sample at once (or in a few big tiles), which can
// keep the graphics card for a tenth of a second. Here a sample is drawn as
// strips of rows sized by how long they take, and the strips of one sample may
// be spread over as many slices as needed. The random numbers of a sample are
// drawn once, at its start, so however it is cut the picture is the same.

import {
  Camera, NoBlending, NormalBlending, Vector4, type BufferGeometry, type Mesh, type PerspectiveCamera, type Scene, type ShaderMaterial, type Texture, type Vector2,
  type WebGLRenderer, type WebGLRenderTarget
} from 'three'
import type { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import { MeshBVH, type BVHOptions } from 'three-mesh-bvh'
import { PathTracingSceneGenerator, type WebGLPathTracer } from 'three-gpu-pathtracer'
import type { BvhAnswer, BvhJob } from './bvh.worker'
import BvhWorker from './bvh.worker?worker&inline'
import { limits } from './resources'
import { breathe, StripSizer, type SliceRoom } from './slices'

/** The library's inner tracer (three-gpu-pathtracer 0.0.28), as far as it is driven from here. */
export interface InnerTracer {
  material: ShaderMaterial & {
    seed: number
    bounces: number
    transmissiveBounces: number
    backgroundAlpha: number
    resolution: Vector2
    sobolTexture: Texture
    stratifiedTexture: { sampler: unknown; init(samples: number, depth: number): void; next(): void }
    onBeforeRender(): void
  }
  alpha: boolean
  samples: number
  _opacityFactor: number
  _subframe: Vector4
  _primaryTarget: WebGLRenderTarget
  _blendTargets: [WebGLRenderTarget, WebGLRenderTarget]
  _sobolTarget: WebGLRenderTarget
  _fsQuad: FullScreenQuad & { _mesh: Mesh }
  _blendQuad: FullScreenQuad & { material: ShaderMaterial & { target1: Texture; target2: Texture; opacity: number } }
  setSize(w: number, h: number): void
  reset(): void
  compileMaterial(): Promise<unknown>
}

interface Generator extends Omit<PathTracingSceneGenerator, 'bvh' | 'generate' | 'generateAsync'> {
  generate(): Generated
  generateAsync(): Promise<Generated>
  geometry: BufferGeometry
  bvh: MeshBVH | Promise<MeshBVH> | null
  _bvhWorker: { generate(g: BufferGeometry, o: BVHOptions): Promise<MeshBVH> } | null
}

/** What the scene generator answers. */
interface Generated {
  bvhChanged: boolean
  bvh: MeshBVH
  needsMaterialIndexUpdate: boolean
  geometry: BufferGeometry
  materials: unknown[]
}

/** The parts of the tracer a scene is handed to. */
interface Handed {
  scene: Scene
  camera: PerspectiveCamera
  _materials: unknown[]
  _previousScene: Scene
  material: Record<'bvh' | 'attributesArray' | 'materialIndexAttribute', { updateFrom(...from: unknown[]): void }>
  updateCamera(): void
  updateMaterials(): void
  updateEnvironment(): void
  updateLights(): void
}

/** Pixels in the very first strip. */
const FIRST_PIXELS = 16384
/** Tiles, for scenes where a single row takes a slice (light walking through skin). */
const TILE_W = 64, TILE_H = 8

/**
 * A program that is ready still has to go through the graphics driver, which
 * does that in the background too. Drawn with sooner, it held up the graphics
 * process, and with it the whole window, for half a second.
 */
const DRIVER_MS = 700
const readySince = new WeakMap<object, number>()

export class Lane {
  /** Units already drawn of the sample in progress. */
  private at = 0
  private tiles = 0
  private sizer = new StripSizer(1, 1)
  private blendMs = 0.2
  /** The sample's area, px. */
  private x = 0
  private y = 0
  private w = 1
  private h = 1

  private program: object | null = null

  constructor(readonly t: WebGLPathTracer, private r: WebGLRenderer, readonly name: string) {
    // Shaders are compiled by compile() below, against the target they draw into.
    this.inner.compileMaterial = () => Promise.resolve()
  }

  get inner(): InnerTracer {
    return this.t._pathTracer as unknown as InnerTracer
  }

  /** Whole samples done. */
  get samples(): number {
    return this.inner.samples
  }

  /** Whether part of a sample is drawn. */
  get midway(): boolean {
    return this.at > 0
  }

  // ── Setting up ───────────────────────────────────────────────────────────

  /** Starts over on the scene last set. `heavy`: its rows are known to take long. */
  begin(heavy: boolean): void {
    const p = this.inner
    // Nothing behind the objects: samples are blended by hand, with coverage.
    p.alpha = p.material.backgroundAlpha !== 1 || !this.r.extensions.has('EXT_float_blend')
    const { width, height } = p._primaryTarget
    const [sx, sy, sw, sh] = p._subframe.toArray()
    this.w = Math.ceil(width * sw)
    this.h = Math.ceil(height * sh)
    this.x = Math.floor(sx * width)
    this.y = Math.floor(sy * height)
    this.cut(heavy)
    this.restart()
  }

  /** Back to no samples, on the same scene. */
  restart(): void {
    this.at = 0
    this.inner.reset()
  }

  private cut(tiles: boolean): void {
    this.tiles = tiles ? Math.ceil(this.w / TILE_W) : 0
    this.sizer = tiles ? new StripSizer(this.tiles * Math.ceil(this.h / TILE_H), 1) : new StripSizer(this.h, Math.max(1, Math.ceil(FIRST_PIXELS / this.w)))
  }

  /** How long the first draw had better wait, ms. */
  get unsettled(): number {
    return this.program ? DRIVER_MS - (performance.now() - readySince.get(this.program)!) : 0
  }

  /** Starts compiling the shader this scene needs, in the background. Returns whether it is ready. */
  compile(): () => boolean {
    const { r } = this, p = this.inner
    // Settles which parts of the shader are switched on.
    p.material.onBeforeRender()
    const before = r.getRenderTarget()
    // The program depends on the target, so a compile against the canvas would be thrown away.
    r.setRenderTarget(p._primaryTarget)
    try {
      r.compile(p._fsQuad._mesh, NO_CAMERA)
    } finally {
      r.setRenderTarget(before)
    }
    const program = (r.properties.get(p.material) as { currentProgram?: { isReady(): boolean } }).currentProgram
    return () => {
      if (program && !program.isReady()) return false
      this.program = program ?? null
      if (program && !readySince.has(program)) readySince.set(program, performance.now())
      return true
    }
  }

  // ── Drawing ──────────────────────────────────────────────────────────────

  /**
   * Draws the next piece of the sample in progress into the slice. `random`
   * runs what draws random numbers. False when the slice has no room for more.
   */
  draw(room: SliceRoom, random: (fn: () => void) => void): boolean {
    const p = this.inner
    const most = this.tiles ? this.tiles - (this.at % this.tiles) : Infinity
    const { count, guess } = this.sizer.fit(this.at, room.left, room.empty, most)
    if (!count) return false
    if (!this.at) this.head(random)
    const at = this.at, sizer = this.sizer
    room.draw(this.name, guess, () => this.strip(at, count), (ms) => sizer === this.sizer && this.learned(at, count, ms))
    this.at += count
    if (this.at < this.sizer.units) return true
    if (p.alpha) room.draw('blend', this.blendMs, () => this.blend(), (ms) => (this.blendMs = ms))
    p.samples++
    this.at = 0
    return true
  }

  /** A small strip that counts for nothing: the first draw of a scene finishes setting the shader up. */
  warm(room: SliceRoom): void {
    const p = this.inner
    p.material.onBeforeRender()
    room.draw(this.name, room.left, () => this.strip(0, 1))
  }

  private learned(at: number, count: number, ms: number): void {
    this.sizer.learn(at, count, ms)
    // Even one row is too long: tiles from the next sample on.
    if (!this.tiles && !this.at && this.sizer.dearest > limits().gpuSliceMs) this.cut(true)
  }

  /** What the library does before a sample's first tile. */
  private head(random: (fn: () => void) => void): void {
    const p = this.inner, m = p.material
    m.onBeforeRender()
    random(() => {
      const opacity = p._opacityFactor / (p.samples + 1)
      if (p.alpha) {
        p._blendQuad.material.opacity = opacity
        m.blending = NoBlending
        m.opacity = 1
      } else {
        m.opacity = opacity
        m.blending = NormalBlending
      }
      const { width, height } = p._primaryTarget
      m.resolution.set(width * p._subframe.z, height * p._subframe.w)
      m.sobolTexture = p._sobolTarget.texture
      m.stratifiedTexture.init(20, m.bounces + m.transmissiveBounces + 5)
      m.stratifiedTexture.next()
      m.seed++
    })
  }

  private strip(at: number, count: number): void {
    const { r } = this, p = this.inner
    const target = p._primaryTarget
    // From the top of the picture down, which is from the target's last row.
    if (this.tiles) {
      const col = at % this.tiles, top = Math.floor(at / this.tiles) * TILE_H, rows = Math.min(TILE_H, this.h - top)
      target.scissor.set(this.x + col * TILE_W, this.y + this.h - top - rows, Math.min(count * TILE_W, this.w - col * TILE_W), rows)
    } else target.scissor.set(this.x, this.y + this.h - at - count, this.w, count)
    target.viewport.set(this.x, this.y, this.w, this.h)

    const before = r.getRenderTarget(), autoClear = r.autoClear, test = r.getScissorTest()
    const scissor = r.getScissor(new Vector4()), viewport = r.getViewport(new Vector4())
    r.setRenderTarget(target)
    r.setScissorTest(true)
    r.autoClear = false
    p._fsQuad.render(r)
    r.setViewport(viewport)
    r.setScissor(scissor)
    r.setScissorTest(test)
    r.setRenderTarget(before)
    r.autoClear = autoClear
  }

  /** Adds the finished sample to the average. */
  private blend(): void {
    const { r } = this, p = this.inner
    // The two targets take turns: the average so far is in the one written last.
    const [from, to] = p.samples % 2 ? [p._blendTargets[1], p._blendTargets[0]] : p._blendTargets
    const m = p._blendQuad.material
    m.target1 = from.texture
    m.target2 = p._primaryTarget.texture
    const before = r.getRenderTarget()
    r.setRenderTarget(to)
    p._blendQuad.render(r)
    r.setRenderTarget(before)
  }

  // ── The scene ────────────────────────────────────────────────────────────

  /**
   * Hands a scene to the tracer now. (Its scene generator adds a group per mesh
   * each time it merges the scene and never clears the last scene's, and the
   * BVH is built over those groups: after a scene with more meshes, whole
   * objects went missing from the next one. Hence the clearGroups.)
   */
  setScene(scene: Scene, camera: PerspectiveCamera): void {
    this.fresh()
    this.generator.geometry.clearGroups()
    this.t.setScene(scene, camera)
  }

  /** A scene is being handed over in steps: until the last, the generator is ahead of the tracer. */
  private handing = false

  /** A generator that knows of no scene, when the last one was never handed over completely. */
  private fresh(): void {
    if (this.handing || this.generator.bvh instanceof Promise) this.generator = new PathTracingSceneGenerator() as unknown as Generator
    this.handing = false
  }

  /**
   * The same a step at a time, with the BVH of a large scene built in a worker.
   * `mine` is asked after every step; false means another render has the
   * tracers and this one stops.
   */
  async setSceneSoon(scene: Scene, camera: PerspectiveCamera, triangles: number, mine: () => boolean): Promise<boolean> {
    this.fresh()
    const g = this.generator, going = (): boolean => mine() && this.generator === g
    g.geometry.clearGroups()
    scene.updateMatrixWorld(true)
    camera.updateMatrixWorld()
    g.setObjects(scene)
    this.handing = true
    let made: Generated
    if (triangles < WORKER_FROM) made = g.generate()
    else {
      g._bvhWorker = { generate: buildBvh }
      try {
        made = await g.generateAsync()
      } catch (err) {
        console.warn('[path] building the scene on the page:', (err as Error).message)
        if (!going()) return false
        this.setScene(scene, camera)
        return true
      }
    }
    // What the library's _updateFromResults does, in its order.
    const t = this.t as unknown as Handed, m = this.inner.material as unknown as Handed['material']
    const steps: (() => void)[] = [
      () => made.bvhChanged && m.bvh.updateFrom(made.bvh),
      () => {
        const a = made.geometry.attributes
        if (made.bvhChanged) m.attributesArray.updateFrom(a.normal, a.tangent, a.uv, a.color)
        if (made.needsMaterialIndexUpdate) m.materialIndexAttribute.updateFrom(a.materialIndex)
      },
      () => {
        t._materials = made.materials
        t._previousScene = t.scene = scene
        t.camera = camera
        t.updateCamera()
        t.updateMaterials()
      },
      () => t.updateEnvironment(),
      () => t.updateLights()
    ]
    for (const step of steps) {
      await breathe()
      if (!going()) return false
      step()
    }
    this.handing = false
    return true
  }

  private get generator(): Generator {
    return (this.t as unknown as { _generator: Generator })._generator
  }

  private set generator(g: Generator) {
    ;(this.t as unknown as { _generator: Generator })._generator = g
  }

  /** Video memory the tracer's targets and scene take (its pictures are counted by path-textures). */
  bytes(): number {
    const p = this.inner
    const px = p._primaryTarget.width * p._primaryTarget.height
    const geo = this.generator.geometry
    const vertices = geo.getAttribute('position')?.count ?? 0
    const triangles = (geo.index?.count ?? vertices) / 3
    // Three float targets; four float attributes and a position a vertex; index, material and about two tree nodes a triangle.
    return px * 16 * 3 + vertices * 16 * 5 + triangles * (16 + 4 + 2 * 48)
  }
}

const NO_CAMERA = new Camera()

/** Below this many triangles the tree takes less time than sending it to the worker and back is worth. */
const WORKER_FROM = 30_000

let worker: Worker | null = null
let jobs = 0
const waiting = new Map<number, (a: BvhAnswer) => void>()

function buildBvh(geometry: BufferGeometry, options: BVHOptions): Promise<MeshBVH> {
  if (!worker) {
    worker = new BvhWorker()
    worker.onmessage = ({ data }: MessageEvent<BvhAnswer>) => {
      waiting.get(data.id)?.(data)
      waiting.delete(data.id)
    }
    worker.onerror = (e) => {
      for (const [id, fn] of waiting) fn({ id, error: e.message || 'the worker stopped' })
      waiting.clear()
      worker = null
    }
  }
  const id = ++jobs
  const { onProgress: _, ...rest } = options as BVHOptions & { onProgress?: unknown }
  const position = (geometry.getAttribute('position').array as Float32Array).slice()
  const index = geometry.index ? (geometry.index.array as Uint32Array).slice() : null
  return new Promise((resolve, reject) => {
    waiting.set(id, (a) => {
      if (a.tree) resolve(MeshBVH.deserialize(a.tree, geometry, { setIndex: false }))
      else reject(new Error(a.error))
    })
    const job: BvhJob = { id, position, index, groups: geometry.groups.map((g) => ({ ...g })), options: rest }
    worker!.postMessage(job, [position.buffer, ...(index ? [index.buffer] : [])])
  })
}
