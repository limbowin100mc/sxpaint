// The graphics-card side of live materials (node-shader.ts writes the code):
// the numbers and pictures a live material reads, pictures drawn from the same
// code for the path tracer and exports, and drawing without waiting for
// shaders to compile.
//
// Compiling a new graph's shader can take a good part of a second. It runs in
// the background, and until it is done the object shows what it showed before
// (or a small, quickly worked out picture of the new look). Renders and
// captures wait for the real thing (see LiveDraws).

import {
  CanvasTexture, ClampToEdgeWrapping, DataTexture, FloatType, GLSL3, LinearFilter, LinearMipmapLinearFilter, Mesh, NearestFilter, NoBlending,
  NoColorSpace, OrthographicCamera, PlaneGeometry, RedFormat, RepeatWrapping, RGBAFormat, ShaderMaterial, SRGBColorSpace, UnsignedByteType,
  WebGLRenderTarget, type Camera, type IUniform, type Material, type Scene, type Texture, type WebGLRenderer
} from 'three'
import type { EvalContext } from './nodes'
import { DATA_WIDTH, hashText, TO_LINEAR, type LiveInput, type LiveShader, type PlaceNumbers, type ShapeChannel } from './node-shader'
import { pictureCanvas } from './pictures'
import { disposeMaterial, getRenderer } from './renderer'
import { holdVideo, onPressure } from './resources'
import { gpuGate, pause } from './slices'

// ── Things several materials share ─────────────────────────────────────────

/** Things made once per key and counted: unused ones stay a while, so undo and sliders find them again. */
class Shared<T extends { dispose(): void }> {
  private all = new Map<string, { value: T; uses: number }>()
  constructor(private spare: number) {}

  take(key: string, make: () => T): T {
    let e = this.all.get(key)
    if (e) this.all.delete(key)
    else e = { value: make(), uses: 0 }
    // Used last: last to go.
    this.all.set(key, e)
    e.uses++
    return e.value
  }

  peek(key: string): T | undefined {
    return this.all.get(key)?.value
  }

  give(key: string): void {
    const e = this.all.get(key)
    if (!e) return
    e.uses--
    this.trim(this.spare)
  }

  trim(keep: number): void {
    let idle = [...this.all.values()].filter((e) => e.uses <= 0).length
    for (const [key, e] of this.all) {
      if (idle <= keep) return
      if (e.uses > 0) continue
      this.all.delete(key)
      e.value.dispose()
      idle--
    }
  }

  values(): T[] {
    return [...this.all.values()].map((e) => e.value)
  }
}

let ids = 0

/** A texture that says how much video memory it holds. */
function held<T extends Texture>(t: T, bytes: number): T {
  const id = `live ${++ids}`
  if (bytes > 4e6) {
    holdVideo(id, bytes)
    t.addEventListener('dispose', () => holdVideo(id, 0))
  }
  return t
}

const tables = new Shared<Texture>(8)
const fieldTextures = new Shared<Field>(4)
const pictures = new Shared<Texture>(6)

function dataTexture(data: Float32Array, width: number, channels: 1 | 4, smooth: boolean): DataTexture {
  const t = new DataTexture(data as unknown as Float32Array<ArrayBuffer>, width, data.length / channels / width, channels === 4 ? RGBAFormat : RedFormat, FloatType)
  t.minFilter = t.magFilter = smooth ? LinearFilter : NearestFilter
  t.needsUpdate = true
  return held(t, data.byteLength)
}

/** How long one go at working out a field may take while the window waits, ms. */
const GO_MS = 25

/** A picture of the object under a graph: its shape is worked out in steps, so a new one doesn't hold up the window. */
class Field {
  texture: Texture | null = null
  private steps: Generator<void, Texture> | null = null

  constructor(private start: () => Generator<void, Texture>) {}

  /** Works on it for a moment, or to the end. True when it is there. */
  step(wait: boolean): boolean {
    this.steps ??= this.start()
    const end = performance.now() + GO_MS
    while (!this.texture) {
      const s = this.steps.next()
      if (s.done) this.texture = s.value
      else if (!wait && performance.now() > end) return false
    }
    return true
  }

  dispose(): void {
    // Lets one that was under way free what it holds.
    this.steps?.return(null!)
    this.texture?.dispose()
  }
}

let grey: DataTexture | null = null
/** Stands in for a picture that is missing or still loading. */
function greyTexture(): DataTexture {
  if (!grey) {
    grey = new DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1)
    grey.needsUpdate = true
  }
  return grey
}

// ── Passes ─────────────────────────────────────────────────────────────────

const quadCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
let quadMesh: Mesh<PlaneGeometry, Material> | null = null

function quadOf(m: Material): Mesh {
  if (!quadMesh) {
    quadMesh = new Mesh(new PlaneGeometry(2, 2), m)
    quadMesh.frustumCulled = false
  }
  quadMesh.material = m
  return quadMesh
}

const QUAD_VERT = 'varying vec2 vUv;\nvoid main() {\n  vUv = uv;\n  gl_Position = vec4( position.xy, 0.0, 1.0 );\n}'

/** Shaders that draw pictures, by their code. A new graph of a known shape finds its shader compiled. */
const passes = new Map<string, ShaderMaterial>()

function passOf(key: string, fragment: () => string, uniforms: Record<string, IUniform>, glsl3 = false): ShaderMaterial {
  let m = passes.get(key)
  if (m) {
    passes.delete(key)
    for (const [k, u] of Object.entries(uniforms)) (m.uniforms[k] ??= { value: null }).value = u.value
    m.uniformsNeedUpdate = true
  } else {
    m = new ShaderMaterial({
      uniforms: Object.fromEntries(Object.entries(uniforms).map(([k, u]) => [k, { value: u.value }])),
      vertexShader: glsl3 ? QUAD_VERT.replace('varying', 'out') : QUAD_VERT,
      fragmentShader: fragment(), blending: NoBlending, depthTest: false, depthWrite: false, ...(glsl3 ? { glslVersion: GLSL3 } : {})
    })
  }
  passes.set(key, m)
  while (passes.size > 40) {
    const old = passes.keys().next().value!
    passes.get(old)!.dispose()
    passes.delete(old)
  }
  return m
}

interface Program {
  isReady(): boolean
  program: WebGLProgram
  cacheKey: string
}
const programsOf = (r: WebGLRenderer, m: Material): { current?: Program; all: Program[] } => {
  const p = r.properties.get(m) as { currentProgram?: Program; programs?: Map<string, Program> }
  return { current: p.currentProgram, all: [...(p.programs?.values() ?? [])] }
}

/** Shaders the graphics driver refused, by the graph's code: these graphs are baked on the processor. */
const broken = new Set<string>()
let bakeAll = false
export const isBroken = (key: string): boolean => bakeAll || broken.has(key)

/** For tests: treats every graph as refused from now on, or no longer. */
export function bakeEverything(on: boolean): void {
  bakeAll = on
}

class Refused extends Error {}

/** Whether a compiled program works. Waits for it if it is still compiling. */
function works(r: WebGLRenderer, p: Program): boolean {
  const gl = r.getContext()
  return gl.isContextLost() || gl.getProgramParameter(p.program, gl.LINK_STATUS) !== false
}

/** Runs `fn` drawing into `target` and puts the renderer back as it was. */
function drawing<T>(r: WebGLRenderer, target: WebGLRenderTarget, fn: () => T): T {
  const saved = { target: r.getRenderTarget(), auto: r.autoClear }
  r.autoClear = false
  r.setRenderTarget(target)
  try {
    return fn()
  } finally {
    r.setRenderTarget(saved.target)
    r.autoClear = saved.auto
  }
}

/** Starts a pass's shader if need be. True when it can draw without waiting (`wait`: waits for it). */
function passReady(r: WebGLRenderer, m: ShaderMaterial, target: WebGLRenderTarget, wait: boolean): boolean {
  return drawing(r, target, () => {
    r.compile(quadOf(m), quadCamera)
    const p = programsOf(r, m).current
    if (!p) return true
    if (!wait && !p.isReady()) return false
    if (!works(r, p)) throw new Refused()
    return true
  })
}

// ── What a live material reads ─────────────────────────────────────────────

/** The object under a graph with shape or picture nodes (paint.ts makes these). */
export interface GraphInputs {
  /** Names the geometry, its size and the pictures loaded: the same key gives the same pictures. */
  key: string
  ctx: EvalContext
}

/** Side of the pictures of an object's places and shape, px. */
const FIELD_PX = 1024

const places = new Map<string, PlaceNumbers>()

/** The numbers a graph's places need, or null without an object. */
export function placeNumbers(on: GraphInputs | undefined): PlaceNumbers | null {
  if (!on?.ctx.mesh?.bounds) return null
  let n = places.get(on.key)
  if (!n) {
    n = on.ctx.mesh.bounds()
    places.set(on.key, n)
    while (places.size > 32) places.delete(places.keys().next().value!)
  }
  return n
}

export interface LiveOn {
  inputs?: GraphInputs
  /** The object's own gradient or pattern, for a texture stack over it. */
  paint?: { key: string; canvas: () => HTMLCanvasElement }
  /** See MaterialSpec.coarse. */
  coarse?: { texture: Texture; key: string }
}

/** A name for exactly what a shader computes with these settings on this object. */
export function liveKey(s: LiveShader, on: LiveOn): string {
  const numbers = hashText(`${s.numbers.join()}|${s.ints.join()}`)
  const reads = s.inputs.map((i) => {
    if (i.kind === 'blur') return `blur(${liveKey(i.shader, on)},${i.radius},${i.size})`
    if (i.kind === 'picture') return `${i.id}${pictureCanvas(i.id) ? '' : '?'}`
    return i.kind === 'paint' ? `paint:${on.paint?.key}` : `${on.inputs?.key}`
  })
  return `${s.key}:${numbers}${s.data ? `:${hashText(s.data.join())}` : ''}${reads.length ? `|${reads.join('|')}` : ''}${on.coarse ? `|${on.coarse.key}` : ''}`
}

/** The uniforms of a compiled graph on an object, and the blurs it needs drawn first. */
export class LiveSet {
  readonly uniforms: Record<string, IUniform>
  private blurs: Blurred[] = []
  private fields: { name: string; field: Field }[] = []
  private free: (() => void)[] = []

  constructor(readonly shader: LiveShader, readonly on: LiveOn) {
    this.uniforms = { uSxN: { value: shader.numbers }, uSxI: { value: shader.ints } }
    if (shader.data) {
      const data = shader.data
      this.uniforms.uSxData = { value: this.take(tables, hashText(data.join()), () => dataTexture(data, DATA_WIDTH, 4, false)) }
    }
    if (on.coarse) this.uniforms.uSxCoarse = { value: on.coarse.texture }
    for (const i of shader.inputs) this.uniforms[i.name] = { value: this.read(i) }
  }

  private take<T extends { dispose(): void }>(from: Shared<T>, key: string, make: () => T): T {
    this.free.push(() => from.give(key))
    return from.take(key, make)
  }

  /** Grey until it is worked out (prepare). */
  private field(i: LiveInput, key: string, start: () => Generator<void, Texture>): Texture {
    const field = this.take(fieldTextures, key, () => new Field(start))
    this.fields.push({ name: i.name, field })
    return field.texture ?? greyTexture()
  }

  private read(i: LiveInput): Texture {
    const mesh = this.on.inputs?.ctx.mesh, key = this.on.inputs?.key
    switch (i.kind) {
      case 'blur': {
        const b = this.take(blurs, `${liveKey(i.shader, this.on)}|${i.radius}|${i.size}`, () => new Blurred(new LiveSet(i.shader, this.on), i.size, i.radius))
        this.blurs.push(b)
        return b.target.texture
      }
      case 'place':
        return this.field(i, `place|${key}`, function* () {
          yield* mesh!.steps!('place')
          const src = mesh!.place!().position, n = src.length / 3
          yield
          const out = new Float32Array(n * 4)
          for (let k = 0; k < n; k++) {
            out[k * 4] = src[k * 3]
            out[k * 4 + 1] = src[k * 3 + 1]
            out[k * 4 + 2] = src[k * 3 + 2]
          }
          yield
          return dataTexture(out, Math.round(Math.sqrt(n)), 4, true)
        })
      case 'shape':
        return this.field(i, `shape|${key}|${[...i.uses].sort().join()}`, function* () {
          for (const c of i.uses) yield* mesh!.steps!(c)
          const out = new Uint8Array(FIELD_PX * FIELD_PX * 4)
          const read: Record<ShapeChannel, () => Float32Array> = { edges: mesh!.edges, cavities: mesh!.cavities, occlusion: mesh!.occlusion }
          ;(['edges', 'cavities', 'occlusion'] as const).forEach((c, k) => {
            if (!i.uses.includes(c)) return
            const v = read[c]()
            for (let p = 0; p < v.length; p++) out[p * 4 + k] = Math.round(Math.max(0, Math.min(1, v[p])) * 255)
          })
          const t = new DataTexture(out, FIELD_PX, FIELD_PX)
          t.magFilter = LinearFilter
          t.minFilter = LinearMipmapLinearFilter
          t.generateMipmaps = true
          t.needsUpdate = true
          return held(t, (out.length * 4) / 3)
        })
      case 'picture': {
        const pic = this.on.inputs ? pictureCanvas(i.id) : null
        if (!pic) return greyTexture()
        return this.take(pictures, i.id, () => flat(pic, true))
      }
      case 'paint': {
        const paint = this.on.paint
        return paint ? this.take(pictures, `paint|${paint.key}`, () => flat(paint.canvas(), false)) : greyTexture()
      }
    }
  }

  /** Works out the pictures it reads, blurs among them. True when all are in; false when it has to be asked again (`wait`: does it all now). */
  prepare(r: WebGLRenderer, wait: boolean): boolean {
    for (const { name, field } of this.fields) {
      if (!field.step(wait)) return false
      this.uniforms[name].value = field.texture
    }
    let ready = true
    for (const b of this.blurs) if (!b.prepare(r, wait)) ready = false
    return ready
  }

  dispose(): void {
    for (const f of this.free.splice(0)) f()
    this.blurs = []
    this.fields = []
  }
}

/** A canvas as numbers: its first row at 0, its colours as they are stored. */
function flat(canvas: HTMLCanvasElement, repeat: boolean): CanvasTexture {
  const t = new CanvasTexture(canvas)
  t.flipY = false
  t.colorSpace = NoColorSpace
  t.wrapS = t.wrapT = repeat ? RepeatWrapping : ClampToEdgeWrapping
  t.anisotropy = 8
  return held(t, (canvas.width * canvas.height * 16) / 3)
}

/** Three box blurs, as the processor's: close to a true soft blur. One direction at a time. */
const BOX = /* glsl */ `
uniform highp sampler2D tSrc;
uniform ivec2 uDir;
uniform int uRadius;
varying vec2 vUv;
void main() {
  int size = textureSize( tSrc, 0 ).x;
  ivec2 at = ivec2( gl_FragCoord.xy ) + size * 8;
  float sum = 0.0;
  for ( int i = - uRadius; i <= uRadius; i ++ ) sum += texelFetch( tSrc, ( at + uDir * i ) % size, 0 ).r;
  gl_FragColor = vec4( sum / float( 2 * uRadius + 1 ), 0.0, 0.0, 1.0 );
}`

const fieldFragment = (s: LiveShader) => (): string => `varying vec2 vUv;\n${s.glsl}\nvoid main() {\n  sxEval( vec2( vUv.x, 1.0 - vUv.y ) );\n  gl_FragColor = vec4( sxValue, 0.0, 0.0, 1.0 );\n}`

/** A node's input drawn to a picture and blurred. Its first row is the square's top. */
class Blurred {
  readonly target: WebGLRenderTarget
  private drawn = false
  private id = `live blur ${++ids}`

  constructor(private source: LiveSet, private size: number, private radius: number) {
    this.target = floatTarget(size)
    this.target.texture.generateMipmaps = true
    this.target.texture.minFilter = LinearMipmapLinearFilter
    this.target.texture.wrapS = this.target.texture.wrapT = RepeatWrapping
    holdVideo(this.id, (size * size * 16) / 3)
  }

  prepare(r: WebGLRenderer, wait: boolean): boolean {
    if (this.drawn) return true
    if (!this.source.prepare(r, wait)) return false
    const first = passOf(`field:${this.source.shader.key}`, fieldFragment(this.source.shader), this.source.uniforms)
    const box = passOf('box', () => BOX, { tSrc: { value: null }, uDir: { value: [1, 0] }, uRadius: { value: this.radius } })
    // Both start compiling at once.
    const a = passReady(r, first, this.target, wait), b = passReady(r, box, this.target, wait)
    if (!a || !b) return false
    const other = floatTarget(this.size)
    const auto = this.target.texture as Texture & { mipmapsAutoUpdate: boolean }
    auto.mipmapsAutoUpdate = false
    const draw = (m: ShaderMaterial, to: WebGLRenderTarget): void => drawing(r, to, () => r.render(quadOf(m), quadCamera))
    draw(first, this.target)
    for (let i = 0; i < 3; i++) {
      for (const [dir, from, to] of [[[1, 0], this.target, other], [[0, 1], other, this.target]] as const) {
        box.uniforms.tSrc.value = from.texture
        box.uniforms.uDir.value = dir
        box.uniformsNeedUpdate = true
        if (i === 2 && to === this.target) auto.mipmapsAutoUpdate = true
        draw(box, to)
      }
    }
    box.uniforms.tSrc.value = null
    other.dispose()
    this.drawn = true
    return true
  }

  /** The graphics card lost everything: draw again. */
  forget(): void {
    this.drawn = false
  }

  dispose(): void {
    this.source.dispose()
    this.target.dispose()
    holdVideo(this.id, 0)
  }
}

const blurs = new Shared<Blurred>(3)

const floatTarget = (size: number): WebGLRenderTarget =>
  new WebGLRenderTarget(size, size, { format: RedFormat, type: FloatType, minFilter: NearestFilter, magFilter: LinearFilter, depthBuffer: false, stencilBuffer: false })

// ── Pictures from live materials ───────────────────────────────────────────

/** The pictures of a live material, drawn on the graphics card. v = 0 in the first row, as textures are. */
export interface LiveBake {
  size: number
  /** Colour, sRGB. */
  color: Texture | null
  /** Green roughness, blue metalness; red the clear coat. */
  rm: Texture | null
  normal: Texture | null
  emission: Texture | null
  /** Red, green and blue all the opacity. */
  opacity: Texture | null
  /** Heights 0..1, one float a pixel (only when asked for). */
  height: Texture | null
}

export type Part = keyof Omit<LiveBake, 'size'>

const PART_CODE: Record<Part, (s: LiveShader) => string> = {
  color: () => 'vec4( sxToLinear( sxColor ), 1.0 )',
  rm: (s) => `vec4( ${s.outputs.clearcoat ? 'sxCoat' : '0.0'}, ${s.outputs.roughness ? 'sxRough' : 'uBase.x'}, ${s.outputs.metalness ? 'sxMetal' : 'uBase.y'}, 1.0 )`,
  normal: () => 'vec4( sxNormal * 0.5 + 0.5, 1.0 )',
  emission: () => 'vec4( sxToLinear( sxEmission ), 1.0 )',
  opacity: () => 'vec4( vec3( sxOpacity ), 1.0 )',
  height: () => 'vec4( sxHeight, 0.0, 0.0, 1.0 )'
}

export interface BakeOptions {
  /** Roughness and metalness where the graph doesn't drive them. */
  base?: { roughness: number; metalness: number }
  height?: boolean
  /** Only these pictures. */
  only?: Part[]
}

class Baked {
  readonly target: WebGLRenderTarget
  readonly out: LiveBake
  readonly parts: Part[]
  done = false
  private id = `live pictures ${++ids}`
  private source: LiveSet
  private job: Promise<void> | null = null

  constructor(private shader: LiveShader, on: LiveOn, readonly size: number, private opts: BakeOptions) {
    const o = shader.outputs
    const all: Part[] = [
      ...(o.color ? ['color' as const] : []), ...(o.roughness || o.metalness || o.clearcoat ? ['rm' as const] : []), ...(o.relief ? ['normal' as const] : []),
      ...(o.emission ? ['emission' as const] : []), ...(o.opacity ? ['opacity' as const] : []), ...(opts.height && o.height ? ['height' as const] : [])
    ]
    this.parts = opts.only ? all.filter((x) => opts.only!.includes(x)) : all
    this.source = new LiveSet(shader, on)
    this.target = new WebGLRenderTarget(size, size, {
      count: Math.max(1, this.parts.length), type: UnsignedByteType, format: RGBAFormat, depthBuffer: false, stencilBuffer: false,
      generateMipmaps: true, minFilter: LinearMipmapLinearFilter, magFilter: LinearFilter, wrapS: RepeatWrapping, wrapT: RepeatWrapping, anisotropy: 8
    })
    this.out = { size, color: null, rm: null, normal: null, emission: null, opacity: null, height: null }
    this.parts.forEach((p, i) => {
      const t = this.target.textures[i]
      if (p === 'color' || p === 'emission') t.colorSpace = SRGBColorSpace
      if (p === 'height') {
        t.format = RedFormat
        t.type = FloatType
      }
      t.userData.shared = true
      this.out[p] = t
    })
    holdVideo(this.id, (this.parts.length * size * size * 16) / 3)
  }

  private pass(): ShaderMaterial {
    const { shader, parts } = this
    return passOf(
      `bake:${shader.key}:${parts.join()}`,
      () => `in vec2 vUv;\nuniform vec2 uBase;\n${TO_LINEAR}\n${parts.map((p, i) => `layout( location = ${i} ) out vec4 o_${p};`).join('\n')}\n${shader.glsl}\nvoid main() {\n  sxEval( vUv );\n  ${parts.map((p) => `o_${p} = ${PART_CODE[p](shader)};`).join('\n  ')}\n}`,
      { ...this.source.uniforms, uBase: { value: [this.opts.base?.roughness ?? 0.5, this.opts.base?.metalness ?? 0] } },
      true
    )
  }

  /** Squares to draw one after another: all at once when it is quick. */
  private tiles(): [number, number, number, number][] {
    const work = (this.size / 1024) ** 2 * Math.max(4, this.shader.cost)
    const n = Math.min(32, 2 ** Math.max(0, Math.ceil(Math.log2(Math.sqrt(work / 120)))))
    const s = this.size / n
    return Array.from({ length: n * n }, (_, i) => [(i % n) * s, Math.floor(i / n) * s, s, s] as [number, number, number, number])
  }

  private draw(r: WebGLRenderer, box: [number, number, number, number], last: boolean): void {
    const m = this.pass()
    for (const t of this.target.textures) (t as Texture & { mipmapsAutoUpdate: boolean }).mipmapsAutoUpdate = last
    this.target.scissorTest = true
    this.target.scissor.set(...box)
    drawing(r, this.target, () => r.render(quadOf(m), quadCamera))
  }

  /** Draws everything now. */
  finish(r: WebGLRenderer): void {
    if (this.done || !this.parts.length) return
    this.source.prepare(r, true)
    passReady(r, this.pass(), this.target, true)
    const tiles = this.tiles()
    tiles.forEach((t, i) => this.draw(r, t, i === tiles.length - 1))
    this.done = true
  }

  /** Draws in short bursts with rests between them, so the window and other programs keep up. */
  async work(r: WebGLRenderer): Promise<void> {
    if (this.done || !this.parts.length) return
    this.job ??= (async () => {
      while (!this.done && !(this.source.prepare(r, false) && passReady(r, this.pass(), this.target, false))) await pause(15)
      const tiles = this.tiles()
      let i = 0, each = 0
      while (!this.done && i < tiles.length) {
        await gpuGate(r).slice((room) => {
          // The first one alone shows what they cost.
          while (!this.done && i < tiles.length && (room.empty || (each > 0 && each <= room.left))) {
            const at = i++
            room.draw('live pictures', each || room.left, () => this.draw(r, tiles[at], at === tiles.length - 1), (ms) => (each = Math.max(ms, each * 0.7)))
          }
        })
      }
      this.done = true
    })().finally(() => (this.job = null))
    return this.job
  }

  /** Draws it now if that takes no waiting and hardly any time. */
  quick(r: WebGLRenderer): boolean {
    if (this.done || !this.parts.length) return true
    if (this.job || !(this.source.prepare(r, false) && passReady(r, this.pass(), this.target, false))) return false
    const tiles = this.tiles()
    if (tiles.length > 1) return false
    this.draw(r, tiles[0], true)
    return (this.done = true)
  }

  forget(): void {
    this.done = false
  }

  dispose(): void {
    // Lets a job under way stop.
    this.done = true
    this.source.dispose()
    this.target.dispose()
    holdVideo(this.id, 0)
  }
}

const bakes = new Shared<Baked>(6)

/** Pictures of a live material that others may be using too. Give them back with release(). */
export interface LivePictures extends LiveBake {
  ready(): boolean
  release(): void
}

export interface TakenBake {
  key: string
  bake: LivePictures
  /** Draws them now. False when the shader doesn't work. */
  finish(): boolean
  /** Draws them in short bursts. False when the shader doesn't work. */
  work(): Promise<boolean>
  /** For MaterialWork.step. */
  step(wait: boolean): boolean
}

/**
 * A graph's pictures at `size` px. The same graph on the same object at the
 * same size gives the same textures. Null when it can't be drawn on the
 * graphics card: bake it on the processor then.
 */
export function takeBake(shader: LiveShader, on: LiveOn, size: number, opts: BakeOptions = {}): TakenBake | null {
  const r = getRenderer()
  if (!r || isBroken(shader.key)) return null
  const key = `${size}|${opts.height ? 'h' : ''}${opts.only?.join() ?? ''}|${shader.outputs.roughness && shader.outputs.metalness ? '' : `${opts.base?.roughness}/${opts.base?.metalness}`}|${liveKey(shader, on)}`
  const b = bakes.take(key, () => new Baked(shader, on, Math.min(size, r.capabilities.maxTextureSize), opts))
  let given = false
  const refused = (err: unknown): false => {
    if (!(err instanceof Refused)) throw err
    broken.add(shader.key)
    return false
  }
  return {
    key,
    bake: {
      ...b.out,
      ready: () => b.done || !b.parts.length,
      release: () => {
        if (!given) bakes.give(key)
        given = true
      }
    },
    step: (wait) => {
      if (b.done || !b.parts.length) return true
      if (isBroken(shader.key)) throw new Refused()
      if (wait) b.finish(r)
      else if (!b.quick(r)) void b.work(r).catch(refused)
      return b.done
    },
    finish: () => {
      try {
        b.finish(r)
        return true
      } catch (err) {
        return refused(err)
      }
    },
    work: async () => {
      try {
        await b.work(r)
        return true
      } catch (err) {
        return refused(err)
      }
    }
  }
}

/** A texture from takeBake as a canvas, its first row at the top (v = 1). Reads back from the graphics card. */
export function textureCanvas(t: Texture): HTMLCanvasElement {
  const r = getRenderer()
  const b = bakes.values().find((x) => x.target.textures.includes(t))
  if (!r || !b) throw new Error('This texture was not drawn by a live material.')
  const S = b.size, px = new Uint8Array(S * S * 4)
  r.readRenderTargetPixels(b.target, 0, 0, S, S, px, undefined, b.target.textures.indexOf(t))
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = S
  const ctx = canvas.getContext('2d')!
  const img = ctx.createImageData(S, S)
  for (let y = 0; y < S; y++) img.data.set(px.subarray(y * S * 4, (y + 1) * S * 4), (S - 1 - y) * S * 4)
  ctx.putImageData(img, 0, 0)
  return canvas
}

// ── Keeping up ─────────────────────────────────────────────────────────────

/** After the graphics card lost its memory: everything drawn here is drawn again when next needed. */
export function forgetLive(): void {
  for (const b of blurs.values()) b.forget()
  for (const b of bakes.values()) b.forget()
}

onPressure(() => {
  for (const s of [bakes, blurs, fieldTextures, pictures, tables]) s.trim(0)
})

/** What a material still needs before it can be drawn. */
export interface MaterialWork {
  /** Does a little. True when nothing is left; `wait` does it all. Throws Refused when the shader won't compile. */
  step(r: WebGLRenderer, wait: boolean): boolean
  /** The live shader's name, or null when the material is made of plain pictures. */
  shader: string | null
  /** Changes the material to processor-made pictures: its shader doesn't work. */
  giveUp(): void
  /** A quick, small version of the material. */
  standIn(): Material
  dispose(): void
}

/** What belongs to a material without being part of it (its userData is copied as text when it is cloned). */
export const extras = new WeakMap<Material, { work?: MaterialWork; release?: () => void }>()

const workOf = (m: Material): MaterialWork | undefined => extras.get(m)?.work
const listOf = (m: Material | Material[]): Material[] => (Array.isArray(m) ? m : [m])
/** Whether a part may not be ready to draw: it has a new material, or one that works its patterns out as it is drawn. */
const isLive = (p: LivePart): boolean => !!p.was || listOf(p.mesh.material).some(workOf)

interface LivePart {
  mesh: Mesh
  /** What the object showed before its material changed. */
  was?: Material | Material[]
}

/**
 * Draws a scene without waiting for its live materials. before() starts
 * whatever isn't ready and shows something else in its place; when it is
 * ready, `again` is called to draw the scene once more.
 */
export class LiveDraws {
  /** The last draw showed stand-ins. */
  waiting = false
  /** Counts the waits, so a new one ends the last. */
  private wait = 0
  private made = new WeakMap<Material, Material>()
  private stood = new Set<Material>()

  constructor(private again: () => void) {}

  /**
   * Call right before drawing `scene`; the returned function puts the
   * materials back afterwards. `exact` waits for everything instead.
   */
  before(r: WebGLRenderer, scene: Scene, camera: Camera, parts: LivePart[], exact: boolean): () => void {
    const live = parts.filter(isLive)
    if (!live.length) {
      this.stop()
      return () => this.settled(parts)
    }
    const late = this.late(r, live, exact, () => r.compile(scene, camera))
    if (!late.size) {
      this.stop()
      return () => this.settled(parts)
    }
    this.waiting = true
    const saved: [Mesh, Material | Material[]][] = []
    for (const p of late) {
      saved.push([p.mesh, p.mesh.material])
      const m = p.mesh.material
      p.mesh.material = p.was ?? (Array.isArray(m) ? m.map((x) => this.standIn(x)) : this.standIn(m))
    }
    // Their shaders are on their way already: only looked at from here on.
    void this.poll(() => this.late(r, parts.filter(isLive), false, () => undefined).size === 0)
    return () => {
      for (const [mesh, m] of saved) mesh.material = m
    }
  }

  /** The parts that can't be drawn yet. `compile` starts the shaders of everything in the scene. */
  late(r: WebGLRenderer, live: LivePart[], wait: boolean, compile: () => void): Set<LivePart> {
    const late = new Set<LivePart>()
    // A shader that turns out not to work changes its material, which is then looked at again.
    for (let round = 0; round < 3; round++) {
      late.clear()
      let changed = false
      const refuse = (w: MaterialWork): void => {
        console.warn('[3d] a node material could not be drawn live; showing it baked')
        if (w.shader) broken.add(w.shader)
        w.giveUp()
        changed = true
      }
      const all = live.flatMap((p) => listOf(p.mesh.material).map((m) => ({ p, m, w: workOf(m) })))
      for (const { p, w } of all) {
        try {
          if (w && !w.step(r, wait)) late.add(p)
        } catch (err) {
          if (!w || !(err instanceof Refused)) throw err
          refuse(w)
        }
      }
      if (!changed) {
        compile()
        for (const { p, m, w } of all) {
          const programs = programsOf(r, m).all
          if (!wait && !programs.every((x) => x.isReady())) late.add(p)
          else if (w?.shader && !programs.every((x) => this.checked(r, x))) refuse(w)
        }
      }
      if (!changed) break
    }
    return late
  }

  private ok = new WeakSet<Program>()
  private checked(r: WebGLRenderer, p: Program): boolean {
    if (this.ok.has(p)) return true
    if (!works(r, p)) return false
    this.ok.add(p)
    return true
  }

  private standIn(m: Material): Material {
    let s = this.made.get(m)
    if (!s) {
      const w = workOf(m)
      if (!w) return m
      s = w.standIn()
      this.made.set(m, s)
      this.stood.add(s)
      m.addEventListener('dispose', () => this.drop(s!))
    }
    return s
  }

  private drop(s: Material): void {
    if (!this.stood.delete(s)) return
    disposeMaterial(s)
  }

  /** Everything was drawn as it should be: the old looks can go. */
  private settled(parts: LivePart[]): void {
    for (const p of parts) {
      if (!p.was) continue
      listOf(p.was).forEach(disposeMaterial)
      p.was = undefined
    }
    for (const s of [...this.stood]) this.drop(s)
    this.made = new WeakMap()
  }

  /**
   * What an object keeps showing when it gets a new material: the last look
   * that was drawn. Frees the one it had if that was never seen.
   */
  replaced(p: LivePart): Material | Material[] {
    if (!p.was) return p.mesh.material
    listOf(p.mesh.material).forEach(disposeMaterial)
    return p.was
  }

  /** Asks for the scene to be drawn again once `ready` says so. A new wait replaces the last. */
  private async poll(ready: () => boolean): Promise<void> {
    const mine = ++this.wait
    do await pause(20)
    while (this.wait === mine && !ready())
    if (this.wait === mine) this.again()
  }

  private stop(): void {
    this.waiting = false
    this.wait++
  }

  dispose(): void {
    this.stop()
    for (const s of [...this.stood]) this.drop(s)
  }
}

// A program is freed with the last material using it, and a slider makes a new
// material for every step. One gone material per program is kept, so its shader
// is still there for the next.
const kept = new Map<string, Material>()

/** Frees a material once its shaders have compiled: the graphics driver keeps asking after one freed while it compiles. */
export function free(m: Material): void {
  const r = getRenderer()
  if (!r || r.getContext().isContextLost() || programsOf(r, m).all.every((p) => p.isReady())) m.dispose()
  else void pause(50).then(() => free(m))
}

/** Frees a live material, but keeps its shader for the next one like it. */
export function retire(m: Material): void {
  const r = getRenderer()
  const all = r ? programsOf(r, m).all : []
  if (!all.length) {
    m.dispose()
    return
  }
  const key = all.map((p) => p.cacheKey).sort().join('\n')
  const last = kept.get(key)
  if (last) free(last)
  kept.delete(key)
  kept.set(key, m)
  while (kept.size > 24) {
    const old = kept.keys().next().value!
    free(kept.get(old)!)
    kept.delete(old)
  }
}
