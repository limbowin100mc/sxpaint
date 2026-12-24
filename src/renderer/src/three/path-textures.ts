// The path tracer's pictures. three-gpu-pathtracer (0.0.28) draws every
// material picture into one stack of 1024 x 1024 layers, so a 4096 px painted
// texture was shrunk in every final render. Here the stack is as large as the
// scene's pictures need in this view, within the video memory sxpaint may
// use. All layers of a stack have one size, so when one picture is large the
// smaller ones share layers, each in a square of its own.
//
// A scene whose pictures are all 1024 px or less gets the stack the library
// made (every picture stretched to a full 1024 px layer), and the same picture.

import {
  LinearFilter, NoToneMapping, RepeatWrapping, RGBAFormat, ShaderMaterial, UnsignedByteType, WebGLArrayRenderTarget, NoBlending,
  Color, type Material, type Mesh, type PerspectiveCamera, type Texture, type WebGLRenderer
} from 'three'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import type { WebGLPathTracer } from 'three-gpu-pathtracer'
import { MATERIAL_FLOATS, writeCraft } from './path-shine'
export { MATERIAL_FLOATS }
import { limits, holdVideo, videoUsedMB } from './resources'
import { fitPictures, largestTexture, layerBytes, noteFit, packSquares, pixelsFor, roundSize, type PicturePlace, type PicturePlan } from './texture-fit'

/** The library's own layer size, and the least a picture gets unless memory runs out. */
const PLAIN = 1024

/** The smallest square a picture gets in a shared layer. */
const MIN_CELL = 256

// ── Where a picture is, as the one number a material can hold ──────────────
// Up to 2047: a whole layer. Above: layer (11 bits), how many halvings of the
// layer its square is (3), and the square's column and row (5 each): 24 bits,
// which a 32-bit float holds exactly.

const CELL_BIT = 2048

export function placeCode(p: PicturePlace, layerSize: number): number {
  const k = Math.round(Math.log2(layerSize / p.size))
  if (k === 0) return p.layer
  return p.layer + CELL_BIT * (k + 8 * (p.x / p.size + 32 * (p.y / p.size)))
}

// One lookup without a choice around it, and no derivatives: this is read some
// twenty times inside the tracer's loop, and compiling it is slow as it is.
const SAMPLE = /* glsl */ `
	vec4 stackPicture( vec2 uv, int code ) {

		vec3 at = vec3( uv, code );
		if ( code >= ${CELL_BIT} ) {

			// A square inside a layer, with a rim of one texel that repeats its far side, so blending across the edge works.
			float share = exp2( - float( ( code >> 11 ) & 7 ) );
			float S = float( textureSize( textures, 0 ).x ) * share;
			vec2 corner = vec2( ( code >> 14 ) & 31, ( code >> 19 ) & 31 );
			at = vec3( ( corner + ( 1.0 + fract( uv ) * ( S - 2.0 ) ) / S ) * share, code & 2047 );

		}

		return textureLod( textures, at, 0.0 );

	}
`

/**
 * The pictures sxpaint's materials have (renderer.ts). The library also reads
 * ones for sheen, iridescence and more; those reads are taken out, which
 * makes up for what stackPicture adds to the compile. A new kind of picture
 * goes in this list.
 */
const USED = new Set(['map', 'alphaMap', 'metalnessMap', 'roughnessMap', 'normalMap', 'emissiveMap'])

const STACK_LINE = 'uniform sampler2DArray textures;'
const READ = /texture2D\( textures, vec3\( uvPrime\.xy, (material\.\w+) \) \)/g

/** The tracer's shader reading pictures through stackPicture, or null when its text isn't what this was written for. */
export function patchReads(shader: string): string | null {
  const reads = shader.match(READ)?.length ?? 0
  // Every read must be one of these: a missed one would show the wrong picture.
  if (!reads || shader.split('textures, vec3(').length - 1 !== reads || shader.split(STACK_LINE).length !== 2) return null
  return shader.replace(READ, (_, field: string) => (USED.has(field.slice('material.'.length)) ? `stackPicture( uvPrime.xy, ${field} )` : 'vec4( 1.0 )')).replace(STACK_LINE, `${STACK_LINE}\n${SAMPLE}`)
}

/**
 * Where MaterialsTexture (three-gpu-pathtracer 0.0.28) writes a material's
 * picture numbers, by field, in its 47 x 4 floats. The unit test checks these
 * against the library.
 */
export const PICTURE_FIELDS: Record<string, number> = {
  map: 3, metalnessMap: 5, roughnessMap: 7, transmissionMap: 10, emissiveMap: 15, normalMap: 16, clearcoatMap: 20, clearcoatRoughnessMap: 22,
  clearcoatNormalMap: 23, sheenColorMap: 31, sheenRoughnessMap: 33, iridescenceMap: 34, iridescenceThicknessMap: 35, specularColorMap: 43,
  specularIntensityMap: 45, alphaMap: 52
}

// ── Which pictures are the same ────────────────────────────────────────────

const hashes = new WeakMap<object, { version: number; hash: string }>()

function canvasHash(c: HTMLCanvasElement, version: number): string | null {
  const known = hashes.get(c)
  if (known?.version === version) return known.hash
  const ctx = c.getContext('2d')
  if (!ctx) return null
  const px = new Uint32Array(ctx.getImageData(0, 0, c.width, c.height).data.buffer)
  let a = 2166136261, b = 0x9e3779b9
  for (let i = 0; i < px.length; i++) {
    a = Math.imul(a ^ px[i], 16777619)
    b = Math.imul(b ^ px[i], 2246822519) ^ (b >>> 15)
  }
  const hash = `${c.width}x${c.height}:${a >>> 0}:${b >>> 0}`
  hashes.set(c, { version, hash })
  return hash
}

export const sourceOf = (t: Texture): string => `${t.source.uuid}:${t.colorSpace}`

/** A name shared by pictures with the same pixels, so ten objects of one material take one layer. */
function contentOf(t: Texture, twins: Set<string>): string {
  const img = t.image as unknown
  if (!twins.has(lookOf(t))) return sourceOf(t)
  if (img instanceof HTMLImageElement && img.src) return `${t.colorSpace}|${t.flipY}|${img.src}`
  const hash = img instanceof HTMLCanvasElement ? canvasHash(img, t.version) : null
  return hash ? `${t.colorSpace}|${t.flipY}|${hash}` : sourceOf(t)
}

const shapeOf = (t: Texture): string => {
  const { w, h } = sizeOf(t)
  return `${w}x${h}|${t.colorSpace}|${t.flipY}`
}

const looks = new WeakMap<object, { version: number; look: string }>()
let small: CanvasRenderingContext2D | null = null

/** A picture's shape and, for a large canvas, a few thousand of its pixels: only those alike in that are worth comparing whole, which takes a tenth of a second each. */
function lookOf(t: Texture): string {
  const c = t.image as unknown
  if (!(c instanceof HTMLCanvasElement) || c.width * c.height <= PLAIN * PLAIN) return shapeOf(t)
  const known = looks.get(c)
  if (known?.version === t.version) return known.look
  if (!small) {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 64
    small = canvas.getContext('2d', { willReadFrequently: true })!
    // Single pixels, not averages: the same picture always gives the same ones.
    small.imageSmoothingEnabled = false
  }
  small.clearRect(0, 0, 64, 64)
  small.drawImage(c, 0, 0, 64, 64)
  let h = 2166136261
  for (const v of new Uint32Array(small.getImageData(0, 0, 64, 64).data.buffer)) h = Math.imul(h ^ v, 16777619)
  const look = `${shapeOf(t)}|${h >>> 0}`
  looks.set(c, { version: t.version, look })
  return look
}

export function sizeOf(t: Texture): { w: number; h: number } {
  const i = t.image as { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number } | null
  return { w: i?.naturalWidth || i?.width || 1, h: i?.naturalHeight || i?.height || 1 }
}

/** The pictures a material carries. */
function picturesOf(material: Material): Texture[] {
  const out: Texture[] = []
  for (const key of USED) {
    const t = (material as unknown as Record<string, Texture | null | undefined>)[key]
    if (t?.isTexture) out.push(t)
  }
  return out
}

// ── The stack ──────────────────────────────────────────────────────────────

export interface Picture {
  /** One of the textures with these pixels: it is the one drawn. */
  texture: Texture
  /** The size the picture has, a power of two. */
  full: number
  /** Pixels one picture width covers in the view, or 0. */
  px: number
}

interface Stack {
  name: string
  renderer: WebGLRenderer
  /** Largest layer allowed (the floor's tracers see the objects' pictures only in soft bounced light). */
  cap: number
  /** Whether the shader can read shared layers. */
  cells: boolean
  target: WebGLArrayRenderTarget | null
  plan: PicturePlan
  /** The pictures by their place in the plan. */
  pictures: Picture[]
  /** What each layer square holds now: a render of the same scene again draws nothing. */
  held: string[]
  /** Pictures of the coming scene in the scene's own order, with how large they show. */
  wanted: Map<string, Picture>
}

const stacks = new WeakMap<WebGLPathTracer, Stack>()

const copy = new ShaderMaterial({
  // `over`: how much more than the picture is drawn, for a shared layer's rim.
  uniforms: { map: { value: null as Texture | null }, over: { value: 1 } },
  vertexShader: 'uniform float over; varying vec2 vUv; void main() { vUv = over > 1.0 ? ( uv - 0.5 ) * over + 0.5 : uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }',
  fragmentShader: `uniform sampler2D map; uniform float over; varying vec2 vUv;
    void main() { gl_FragColor = over > 1.0 ? textureGrad( map, fract( vUv ), dFdx( vUv ), dFdy( vUv ) ) : texture2D( map, vUv ); }`,
  blending: NoBlending,
  depthTest: false,
  depthWrite: false
})
const quad = new FullScreenQuad(copy)

interface Internals {
  _pathTracer: { material: ShaderMaterial & { textures: Texture<unknown>; materials: { image: { data: Float32Array }; needsUpdate: boolean; updateFrom(m: Material[], t: Texture[]): void } } }
  _materials: Material[]
  updateMaterials(): void
  dispose(): void
}

/** Gives a tracer this stack instead of the library's. */
export function ownPictures(t: WebGLPathTracer, renderer: WebGLRenderer, name: string, cap = Infinity): void {
  const inner = t as unknown as Internals
  const material = inner._pathTracer.material
  const patched = patchReads(material.fragmentShader)
  if (patched) {
    material.fragmentShader = patched
    material.needsUpdate = true
  }
  const s: Stack = { name, renderer, cap, cells: !!patched, target: null, plan: { size: 0, layers: 0, places: [] }, pictures: [], held: [], wanted: new Map() }
  stacks.set(t, s)
  const first = (material.textures as unknown as { renderTarget?: { dispose(): void } }).renderTarget
  inner.updateMaterials = () => {
    layOut(s, inner)
    t.reset()
  }
  const dispose = inner.dispose.bind(t)
  inner.dispose = () => {
    dispose()
    s.target?.dispose()
    s.target = null
    s.held = []
    holdVideo(`path pictures ${name}`, 0)
  }
  inner.updateMaterials()
  // The library's own 1024 px stack is never used again.
  first?.dispose()
}

/** The pictures of a scene in its own order, each with how large it shows, by the source of the textures they are seen through. */
export function wantedPictures(parts: Mesh[], camera: PerspectiveCamera, width: number, height: number, cap = Infinity): Map<string, Picture> {
  const wanted = new Map<string, Picture>()
  const uses = parts.flatMap((mesh) => picturesOf(mesh.material as Material).map((texture) => ({ mesh, texture })))
  const count = new Map<string, Set<string>>()
  for (const { texture } of uses) {
    const k = lookOf(texture)
    if (!count.has(k)) count.set(k, new Set())
    count.get(k)!.add(sourceOf(texture))
  }
  const twins = new Set([...count].filter(([, v]) => v.size > 1).map(([k]) => k))
  // Each picture by its pixels, then every texture with those pixels by its source.
  const byContent = new Map<string, Picture>()
  const measured = new Map<string, number>()
  for (const { mesh, texture } of uses) {
    const name = contentOf(texture, twins)
    let p = byContent.get(name)
    if (!p) {
      const { w, h } = sizeOf(texture)
      byContent.set(name, (p = { texture, full: roundSize(Math.max(w, h), 1, 16384), px: 0 }))
    }
    wanted.set(sourceOf(texture), p)
    if (p.full > PLAIN && cap > PLAIN) {
      const key = `${mesh.uuid}|${texture.repeat.x}|${texture.repeat.y}`
      let px = measured.get(key)
      if (px === undefined) measured.set(key, (px = pixelsFor({ geometry: mesh.geometry, matrixWorld: mesh.matrixWorld, repeat: [texture.repeat.x, texture.repeat.y] }, { camera, width, height })))
      p.px = Math.max(p.px, px)
    }
  }
  return wanted
}

/** Tells a tracer what is about to be traced and from where: its pictures are sized for this view. Before each setScene. */
export function viewPictures(t: WebGLPathTracer, parts: Mesh[], camera: PerspectiveCamera, width: number, height: number): void {
  const s = stacks.get(t)
  if (s) s.wanted = wantedPictures(parts, camera, width, height, s.cap)
}

/** Decides each picture's size and place, writes them into the materials, and makes the stack. The pictures are drawn by loadPictures. */
function layOut(s: Stack, inner: Internals): void {
  const material = inner._pathTracer.material
  const materials = inner._materials ?? []
  // Every texture the tracer will read, in the scene's order (the library sorts by random ids), and the picture it stands for.
  const used = new Map<string, Texture>()
  for (const m of materials) for (const t of picturesOf(m)) used.set(sourceOf(t), t)
  for (const [key, t] of used) if (!s.wanted.has(key)) s.wanted.set(key, { texture: t, full: PLAIN, px: 0 })
  const textures = new Map([...s.wanted.keys()].filter((k) => used.has(k)).map((k) => [k, used.get(k)!]))
  const pictures = [...new Set([...textures.keys()].map((k) => s.wanted.get(k)!))]

  const most = Math.min(s.cap, largestTexture())
  const wishes = pictures.map((p) => ({ px: Math.min(p.px, p.full), size: p.full <= PLAIN ? PLAIN : Math.max(PLAIN, Math.min(p.full, roundSize(p.px, PLAIN, most))) }))
  if (s.cells && wishes.some((w) => w.size > PLAIN)) pictures.forEach((p, i) => { if (p.full < PLAIN) wishes[i].size = Math.max(MIN_CELL, p.full) })
  // What is left of the video memory, and always up to half of all sxpaint may use: a full card must not blur the final picture more than it has to.
  const mine = s.target ? layerBytes(s.target.depth, s.target.width) / 1048576 : 0
  const room = Math.max(limits().videoMB - (videoUsedMB() - mine), limits().videoMB / 2) * 1048576
  let sizes = fitPictures(wishes, room, { min: MIN_CELL * 2, cells: s.cells })
  if (!s.cells) sizes = sizes.map(() => Math.max(1, ...sizes))
  // The floor's tracers only see the pictures in soft light, so only the main one's count.
  if (s.cap === Infinity) noteFit(wishes.map((w) => w.size), sizes)
  const plan = pictures.length ? packSquares(sizes) : { size: 1, layers: 1, places: [] }

  if (!s.target || s.target.width !== plan.size || s.target.depth !== plan.layers) {
    s.target?.dispose()
    s.target = new WebGLArrayRenderTarget(plan.size, plan.size, plan.layers, {
      format: RGBAFormat, type: UnsignedByteType, minFilter: LinearFilter, magFilter: LinearFilter, wrapS: RepeatWrapping, wrapT: RepeatWrapping,
      generateMipmaps: false, depthBuffer: false
    })
    s.held = []
    holdVideo(`path pictures ${s.name}`, layerBytes(plan.layers, plan.size))
  }
  s.plan = plan
  s.pictures = pictures
  material.textures = s.target.texture as unknown as Texture

  // The library numbers the pictures by their place in this list; each number becomes the picture's code.
  const list = [...textures.values()]
  const codes = [...textures.keys()].map((k) => placeCode(plan.places[pictures.indexOf(s.wanted.get(k)!)], plan.size))
  material.materials.updateFrom(materials, list)
  writeCodes(material.materials.image.data, materials, codes)
  writeCraft(material.materials.image.data, materials)
  material.materials.needsUpdate = true
}

/** Replaces the picture numbers in the materials' floats by where the pictures are. */
export function writeCodes(data: Float32Array, materials: object[], codes: number[]): void {
  materials.forEach((m, i) => {
    if ('isFogVolumeMaterial' in m) return
    for (const key in PICTURE_FIELDS) {
      const at = i * MATERIAL_FLOATS + PICTURE_FIELDS[key]
      if (data[at] >= 0) data[at] = USED.has(key) ? codes[data[at]] : -1
    }
  })
}

/**
 * Draws pictures into the stack for up to `budgetMs` (at least one). True when
 * all are in: until then nothing should be traced. Sending a 4096 px picture
 * to the graphics card takes tens of milliseconds, so a big scene spreads
 * them over several frames.
 */
export function loadPictures(t: WebGLPathTracer, budgetMs: number): boolean {
  const s = stacks.get(t)
  if (!s?.target) return true
  const r = s.renderer
  const todo = s.pictures.map((p, i) => ({ p, at: s.plan.places[i], i, name: `${sourceOf(p.texture)}:${p.texture.version}:${JSON.stringify(s.plan.places[i])}` })).filter((x) => s.held[x.i] !== x.name)
  if (!todo.length) return true
  const start = performance.now()
  const target = r.getRenderTarget(), toneMapping = r.toneMapping, autoClear = r.autoClear
  const clear = r.getClearColor(new Color()), alpha = r.getClearAlpha()
  r.toneMapping = NoToneMapping
  r.autoClear = false
  r.setClearColor(0x000000, 0)
  let left = todo.length
  try {
    for (const { p, at, i, name } of todo) {
      const known = (r.properties.get(p.texture) as { __webglTexture?: unknown }).__webglTexture
      copy.uniforms.map.value = p.texture
      copy.uniforms.over.value = at.size < s.plan.size ? at.size / (at.size - 2) : 1
      s.target.viewport.set(at.x, at.y, at.size, at.size)
      s.target.scissor.set(at.x, at.y, at.size, at.size)
      s.target.scissorTest = true
      r.setRenderTarget(s.target, at.layer)
      r.clear(true, false, false)
      quad.render(r)
      s.held[i] = name
      left--
      // A large picture sent only for this: its copy in the stack is enough.
      if (!known && p.full > PLAIN && !p.texture.isRenderTargetTexture) p.texture.dispose()
      if (performance.now() - start >= budgetMs) break
    }
  } finally {
    copy.uniforms.map.value = null
    r.setRenderTarget(target)
    r.toneMapping = toneMapping
    r.autoClear = autoClear
    r.setClearColor(clear, alpha)
  }
  return left === 0
}

/** The stack a tracer has now, for tests and the render's answer. */
export function pictureStack(t: WebGLPathTracer): { size: number; layers: number; pictures: number; mb: number } | null {
  const s = stacks.get(t)
  return s?.target ? { size: s.plan.size, layers: s.plan.layers, pictures: s.pictures.length, mb: layerBytes(s.plan.layers, s.plan.size) / 1048576 } : null
}
