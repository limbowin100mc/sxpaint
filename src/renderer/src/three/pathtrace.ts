// The path-traced render: real light bounces, so glass refracts, metal
// reflects the scene, light bleeds between parts and shadows soften by the
// light's true size. Built on three-gpu-pathtracer (WebGL).
//
// Three tracers share the work:
//   main     the objects, lit by the lights and surroundings, over transparency
//   shadow   the canvas as a white floor with the objects invisible to the
//            camera (matte) but still casting shadows: the floor's light
//   plain    the floor alone, at low resolution: its light with nothing in the way
// shadow / plain is how much light the objects take from the canvas, which
// becomes the drop shadow under the transparent layer. The sum then goes
// through the same bloom and view transform as the high-quality render.
//
// Samples are drawn in short strips (path-lane.ts) handed to the graphics card
// a slice at a time (slices.ts), so the desktop stays smooth and the window
// answers. They accumulate while the picture refines on the canvas, or all in
// one call when something needs the finished picture before it can go on.
//
// On a card with ray tracing the native core traces instead (path-native.ts):
// the same three pictures, the same light, many times faster. Everything after
// the tracing is the same for both, and WebGL takes over whenever the core
// can't: no such card, a failure, or a caller that can't wait.

import {
  BufferAttribute, CustomBlending, DataTexture, DataUtils, OneFactor, type Object3D, MeshBasicMaterial, MeshNormalMaterial, Color, EquirectangularReflectionMapping, FloatType, Vector4, type Euler, HalfFloatType, LinearFilter, Mesh, MeshStandardMaterial, NoBlending, RGBAFormat,
  Scene, ShaderMaterial, Vector2, Vector3, WebGLRenderTarget, DirectionalLight, PointLight, RectAreaLight,
  type BufferGeometry, type Light, type Material, type MeshPhysicalMaterial, type PerspectiveCamera, type Texture, type WebGLRenderer
} from 'three'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import { FogVolumeMaterial, PhysicalCamera, PhysicalSpotLight, ShapedAreaLight, WebGLPathTracer } from 'three-gpu-pathtracer'
import { fogBoundary, type SssFog } from './sss'
import { craftGuide } from './craft'
import { addGuides, allowGuides, GUIDE_SAMPLES, isClear, showGuide } from './path-guide'
import { addShine, needsTangents } from './path-shine'
import { loadPictures, ownPictures, viewPictures } from './path-textures'
import { resolveLinear, warmResolve, type ResolveOptions } from './hq'
import { Lane } from './path-lane'
import { holdVideo, limits, readHardware } from './resources'
import { ContextLostError, gpuGate, breathe, compiled, pause, readHalfSoon, warmPasses, resetCount, type SliceRoom } from './slices'
import { cleanIpcError, nativeDenoise, nativeOptions, nativeStatus, nativeTracer } from '../engine/native'
import { dropLane, freeTracer, laneTexture, readLane, sendScene, traceFor, type LaneNo, type NativePart } from './path-native'
import { addRoom, NO_ROOM, setTracerRoom, type Room } from './near-light'
import type { LightKind } from './types'

/** A light as the path tracer should see it. Far lights (preset key, fill, rim and suns) become discs of their apparent size. */
export interface PathLight {
  light: Light
  kind: 'far' | LightKind
  /** Far lights: the angular radius, radians (0 stays a hard directional light). Point and spot: the bulb's radius, pixels. */
  spread: number
}

/** A scene ready to trace, gathered from a 3D layer. */
export interface PathRig {
  camera: PerspectiveCamera
  /** Meshes to trace, each with the material the path tracer uses for it. */
  meshes: {
    mesh: Mesh
    material: MeshPhysicalMaterial
    /** An object cut into its texture tiles: the whole of it on the first piece, for what fills its inside, and null on the others. */
    whole?: Mesh | null
    /** Drawn once for each of these, a column-major matrix in the mesh's own frame, instead of where the mesh is. */
    copies?: Float32Array
    /** A colour for each copy, linear light, that multiplies the material's. */
    tints?: Float32Array
  }[]
  lights: PathLight[]
  /** An equirectangular picture of the surroundings, or null for none. */
  environment: Texture | null
  envRotation: Euler
  envIntensity: number
  /** How far off the surroundings hang (near-light.ts); without it, endlessly far. */
  room?: Room
  /** An opening of the lens (its radius) and how far off it is sharp, world px. Without it everything is sharp. */
  lens?: { radius: number; focus: number }
  /** The canvas floor that takes the drop shadow, or null when shadows are off. */
  floor: Mesh | null
  /** How dark a full shadow is, 0 to 1. */
  groundOpacity: number
  /** Where the objects are, world px. */
  centre: Vector3
  radius: number
}

export interface PathSettings extends ResolveOptions {
  samples: number
  bounces: number
  denoise: boolean
  /** Trace only this part of the frame: fractions of its width and height from the top left. */
  region?: { x: number; y: number; w: number; h: number }
  /** One of many in a row while something moves: few samples, and the native core takes their grain out itself. */
  live?: boolean
  /** Shown while it refines: the pictures along the way come without their grain. Only the native core can. */
  soft?: boolean
  /** The size the materials' pictures are for, when it isn't the traced one: live pictures share theirs with the full one. */
  sharpFor?: { w: number; h: number }
}

let white: Texture | null = null

/** Even white surroundings: under them the light a surface gets is how open it is (ambient occlusion). */
export function whitePanorama(): Texture {
  if (!white) {
    // Big enough for the tracer's importance sampling, which works per row and column.
    const t = new DataTexture(new Float32Array(64 * 32 * 4).fill(1), 64, 32, RGBAFormat, FloatType)
    t.mapping = EquirectangularReflectionMapping
    t.needsUpdate = true
    white = t
  }
  return white
}

declare module 'three-gpu-pathtracer' {
  interface WebGLPathTracer {
    /** Internal: the tracer the class drives. */
    _pathTracer: { setSize(w: number, h: number): void; _subframe: Vector4 }
  }
}

interface Tracers {
  r: WebGLRenderer
  main: Lane
  shadow: Lane
  plain: Lane
}

/** For the private test copy: the scene as it goes to the tracer, the light it gathered, and how long that took. */
export const pathProbe = {
  /** Changes the scene on its way in. */
  change: null as ((rig: PathRig) => PathRig) | null,
  rig: null as PathRig | null,
  lights: [] as Light[],
  camera: null as PerspectiveCamera | null,
  bounces: 0,
  size: [0, 0] as [number, number],
  /** When the first and the last sample were drawn, ms. */
  from: 0,
  to: 0,
  on: false,
  /** Which tracer drew it: 'native' or 'webgl'. */
  by: '',
  /** The averaged samples as they came, linear, rows from the bottom up. */
  light: null as { w: number; h: number; data: Float32Array } | null
}

let tracers: Tracers | null = null
/** The render the tracers are set up for. */
let owner: PathRender | null = null

function makeTracer(r: WebGLRenderer, scale: number): WebGLPathTracer {
  const t = new WebGLPathTracer(r)
  t.renderToCanvas = false
  t.rasterizeScene = false
  t.dynamicLowRes = false
  t.renderDelay = 0
  t.minSamples = 0
  t.fadeDuration = 0
  // Sized by each render (see build), never by whatever size the shared canvas has at the moment:
  // the floor tracers' resolution sets how wide the shadow blur reaches.
  t.synchronizeRenderSize = false
  t.renderScale = scale
  t.multipleImportanceSampling = true
  t.transmissiveBounces = 10
  // Blurs glossy bounces a little after a rough one: far fewer bright speckles.
  t.filterGlossyFactor = 0.5
  // No stable noise: on reset it puts the sample tables back in order unshuffled, so the samples
  // creep through their range and the lighting comes out biased (a floor 70% too bright or too dark).
  // Repeatable pictures come from the seeded random source instead (see seeded and build).
  ;(t as unknown as { stableNoise: boolean }).stableNoise = false
  scatterSeesLight(t)
  addRoom(t)
  averageCovered(t)
  addShine(t)
  addGuides(t)
  return t
}

const AVERAGE_FROM = 'gl_FragColor.rgb = color1.rgb * ( invOpacity * color1.a / totalAlpha ) + color2.rgb * ( opacity * color2.a / totalAlpha );'
const EMPTY_FROM = 'if ( color1.a != 0.0 || color2.a != 0.0 ) {'

/**
 * The samples' light is averaged as it is, with their coverage beside it
 * (premultiplied), which is what every step after the tracer works with. The
 * library divides the coverage out again: half-clear objects then came out
 * nearly solid, half-covered edges too bright, and light on glass whose ray
 * went on through to the background was lost.
 */
function averageCovered(t: WebGLPathTracer): void {
  const m = (t as unknown as { _pathTracer: { _blendQuad: { material: ShaderMaterial } } })._pathTracer._blendQuad.material
  if (![AVERAGE_FROM, EMPTY_FROM].every((k) => m.fragmentShader.split(k).length === 2)) throw new Error('three-gpu-pathtracer averages its samples in a new way: look at averageCovered.')
  m.fragmentShader = m.fragmentShader.replace(AVERAGE_FROM, 'gl_FragColor.rgb = color1.rgb * invOpacity + color2.rgb * opacity;').replace(EMPTY_FROM, 'if ( true ) {')
  m.needsUpdate = true
}

const SCATTER_FROM = 'bool isBelowSurface = ! surf.volumeParticle && dot( scatterRec.direction, surf.faceNormal ) < 0.0;'

/**
 * Light that has scattered in a fog (subsurface, sss.ts) has left its straight line:
 * when it leaves the object it should gather the surroundings and the lights, not show
 * the background through the object (the tracer treats it as still looking straight
 * through, as after glass, which made subsurface objects see-through and dark).
 */
function scatterSeesLight(t: WebGLPathTracer): void {
  const m = (t as unknown as { _pathTracer: { material: ShaderMaterial } })._pathTracer.material
  const src = m.fragmentShader
  if (![SCATTER_FROM, WALK_FROM, LOOP_FROM, SKIP_FROM, ROW_FROM, LAP_FROM, MEDIUM_FROM, INSIDE_FROM, REACH_FROM, BEHIND_FROM, THROUGH_FROM].every((k) => src.split(k).length === 2)) return
  m.fragmentShader = src
    .replace(SCATTER_FROM, `${SCATTER_FROM}\n\t\t\t\t\t\tif ( surf.volumeParticle ) state.transmissiveRay = false;`)
    .replace(WALK_FROM, `${WALK_FROM}\n\t\t\t\t\t\t\tif ( sxWalk > 0 ) { sxWalk --; i --; }`)
    .replace(LOOP_FROM, `int sxWalk = SX_WALK;\n\t\t\t\t\t${LOOP_FROM}`)
    .replace(SKIP_FROM, 'if ( ! material.castShadow && state.isShadowRay && hitType != FOG_HIT ) {')
    .replace(MEDIUM_FROM, 'if ( ! surf.frontFace && ! surf.volumeParticle ) {')
    .replace(BEHIND_FROM, `${BEHIND_FROM} * backgroundAlpha`)
    .replace(THROUGH_FROM, `vec3 sxTint = clamp( state.throughputColor, 0.0, 1.0 );
\t\t\t\t\t\t\t\tfloat sxLeast = min( sxTint.r, min( sxTint.g, sxTint.b ) );
\t\t\t\t\t\t\t\tgl_FragColor.rgb += ( sxTint - sxLeast ) * ( 1.0 - backgroundAlpha );
\t\t\t\t\t\t\t\tgl_FragColor.a = mix( 1.0 - sxLeast, 1.0, backgroundAlpha );`)
    .replace(REACH_FROM, 'state.traversals = bounces > 1 ? bounces - i : transmissiveBounces;')
    .replace(INSIDE_FROM, 'bool isTransmissiveRay = ( bounces > 1 || material.transmission > 0.0 ) && ! surf.volumeParticle')
    .replace(ROW_FROM, 'uint sxRows = uint( textureSize( stratifiedTexture, 0 ).y );\n\t\tfloat sxLap = float( sobolBounceIndex / sxRows );\n\t\tivec2 uv = ivec2( v, sobolBounceIndex % sxRows );')
    .replace(LAP_FROM, 'return fract( stratifiedSample + pixelSeed.r + sxLap * vec4( 0.6180340, 0.7548777, 0.5698403, 0.4655712 ) );')
  m.defines.SX_WALK = WALK_STEPS
  m.needsUpdate = true
}

/**
 * A walk through a subsurface fog takes many steps, and its colour comes from the
 * long walks (each step keeps nearly all its light): counted as bounces, the walks
 * were cut short and the objects came out grey and dark. Steps in a fog have their
 * own budget, like the tracer's own for glass. 48 looks the same as 160 (skin within
 * 1%); 16 starts to lose the deep colour. Subsurface still traces 15-25 times slower
 * than plain surfaces: the GPU waits for each group's longest path, and most of it is
 * crossing the skin and fog and bouncing back inside the skin, not the walk.
 */
const WALK_STEPS = 48
const WALK_FROM = 'state.accumulatedRoughness += 0.2;'
const LOOP_FROM = 'for ( int i = 0; i < bounces; i ++ ) {'
/**
 * The tracer packs fog materials with "casts no shadow", and skips such surfaces on
 * rays after a diffuse or see-through bounce: light that came in through the skin
 * walked straight through the fog. A fog's particles are never skipped.
 */
const SKIP_FROM = 'if ( ! material.castShadow && state.isShadowRay ) {'
/**
 * The sample table has a row per bounce the tracer expects; past its end every step drew
 * the same numbers (the same step length and direction), so a long walk went straight.
 * Rows past the end take the table again, shifted by the golden ratio each lap. Paths
 * that stay inside the table (every scene without subsurface) are as before.
 */
const ROW_FROM = 'ivec2 uv = ivec2( v, sobolBounceIndex );'
/**
 * After a bounce off the inside of a surface the tracer tints the light by the medium it
 * crossed. A fog particle's record leaves that side and tint unset, so every walk was
 * tinted to black after its first step. Fog particles have no such medium.
 */
const MEDIUM_FROM = 'if ( ! surf.frontFace ) {'
/**
 * A bounce off the back of any surface counts as inside glass and is free. With one bounce
 * only (the occlusion pass) that gave backs seen through a pattern's holes twice the light
 * of the fronts. Only see-through materials get it there; with more bounces all is as before.
 */
const INSIDE_FROM = 'bool isTransmissiveRay = ! surf.volumeParticle'
/**
 * A ray that went through everything adds the surroundings' light, also when the
 * background is empty. Seen through a half-clear object that is light on nothing.
 * What tinted glass took out of the ray does count: it covers what is behind it
 * like a film, exactly as dark and as coloured as the glass over white.
 */
const BEHIND_FROM = 'gl_FragColor.rgb += sampleBackground( ray.direction, rand2( 2 ) ) * state.throughputColor'
const THROUGH_FROM = 'gl_FragColor.a = backgroundAlpha;'
/** Light may cross as many holes as there are bounces left. With one bounce it got through none, and insides were black. */
const REACH_FROM = 'state.traversals = bounces - i;'
const LAP_FROM = 'return fract( stratifiedSample + pixelSeed.r ); // blue noise + stratified samples'

/** The fog just inside a subsurface object, in world space (its skin is the object's own path material). */
function fogOf(mesh: Mesh, fog: SssFog): Mesh | null {
  mesh.updateWorldMatrix(true, false)
  // Far enough in that the skin and the fog never share a hit, near enough not to show.
  const inset = Math.min(0.6, 0.1 / fog.density)
  const geo = fogBoundary(mesh.geometry, mesh.matrixWorld, Math.max(0.15, inset))
  if (!geo) return null
  const material = new FogVolumeMaterial({ color: fog.albedo.clone(), density: fog.density })
  const m = new Mesh(geo, material)
  m.matrixAutoUpdate = false
  m.updateMatrixWorld(true)
  return m
}

/**
 * The tracer draws on Math.random in places its stable-noise switch doesn't
 * reach (it rebuilds its sample tables on the first sample). Sampling runs
 * with this seeded sequence instead, restarted for each new scene, so the
 * same scene always traces to the same picture.
 */
let traceSeed = 1
function seeded<T>(fn: () => T): T {
  const random = Math.random
  Math.random = () => {
    traceSeed = (Math.imul(traceSeed, 1664525) + 1013904223) >>> 0
    return traceSeed / 4294967296
  }
  try {
    return fn()
  } finally {
    Math.random = random
  }
}

/**
 * Every scene, and again after its warm-up, starts its random sequence afresh:
 * the sample tables are rebuilt (and shuffled) from the fixed seed on the next
 * sample, so the same scene traces to the same picture whatever was traced
 * before it and however long its shaders took.
 */
function restartRandom(t: Tracers): void {
  traceSeed = 1
  for (const lane of [t.main, t.shadow, t.plain]) {
    const m = lane.inner.material
    m.seed = 0
    m.stratifiedTexture.sampler = null
  }
}

/** The tracers being made: their noise tables take a while each, so they are made one after the other. */
let making: { r: WebGLRenderer; made: WebGLPathTracer[]; seed: number } | null = null

/** Does the next step of making them. The last one completes `tracers`. */
function makeNext(r: WebGLRenderer): void {
  if (making?.r !== r) making = { r, made: [], seed: 0x2f6b1d }
  const m = making
  // Its constructor warns that the WebGL tracer is deprecated in favour of WebGPU; sxpaint renders with WebGL.
  const warn = console.warn
  console.warn = () => {}
  // It also compiles its shader for its first, empty scene, which would take as long as the real one: see Lane.compile.
  const compileAsync = r.compileAsync
  r.compileAsync = (scene) => Promise.resolve(scene)
  // Each tracer makes a blue-noise texture from Math.random; a fixed seed makes every launch trace alike.
  const random = Math.random
  Math.random = () => {
    m.seed = (Math.imul(m.seed, 1664525) + 1013904223) >>> 0
    return m.seed / 4294967296
  }
  try {
    // The order of all this is part of every picture: whatever three.js makes takes numbers from the same sequence.
    if (m.made.length < 3) {
      m.made.push(makeTracer(r, [1, 0.5, 0.125][m.made.length]))
      return
    }
    const [main, shadow, plain] = m.made
    // The floor sees the objects' pictures only in soft bounced light: 1024 px is plenty there.
    ownPictures(main, r, 'main')
    ownPictures(shadow, r, 'shadow', 1024)
    ownPictures(plain, r, 'plain', 1024)
    tracers = { r, main: new Lane(main, r, 'main'), shadow: new Lane(shadow, r, 'shadow'), plain: new Lane(plain, r, 'plain') }
    making = null
  } finally {
    console.warn = warn
    r.compileAsync = compileAsync
    Math.random = random
  }
}

function getTracers(r: WebGLRenderer): Tracers {
  while (!tracers || tracers.r !== r) makeNext(r)
  return tracers
}

/** The same without holding up the window. */
async function tracersSoon(r: WebGLRenderer): Promise<void> {
  while (!tracers || tracers.r !== r) {
    if (r.getContext().isContextLost()) throw new ContextLostError()
    makeNext(r)
    await breathe()
  }
}

/** Whether this computer can path trace: float render targets are required. */
export function pathSupported(r: WebGLRenderer): boolean {
  return r.capabilities.isWebGL2 !== false && r.extensions.has('EXT_color_buffer_float')
}

/**
 * Tangents for normal maps, which the path tracer needs as an attribute.
 * Indexed geometry gets three.js's own; a triangle soup gets one per triangle.
 */
function ensureTangents(geo: BufferGeometry): void {
  if (geo.getAttribute('tangent') || !geo.getAttribute('uv') || !geo.getAttribute('normal')) return
  if (geo.index) {
    geo.computeTangents()
    return
  }
  const pos = geo.getAttribute('position'), uv = geo.getAttribute('uv'), nor = geo.getAttribute('normal')
  const out = new Float32Array(pos.count * 4)
  const e1 = new Vector3(), e2 = new Vector3(), t = new Vector3(), n = new Vector3()
  for (let i = 0; i + 2 < pos.count; i += 3) {
    e1.set(pos.getX(i + 1) - pos.getX(i), pos.getY(i + 1) - pos.getY(i), pos.getZ(i + 1) - pos.getZ(i))
    e2.set(pos.getX(i + 2) - pos.getX(i), pos.getY(i + 2) - pos.getY(i), pos.getZ(i + 2) - pos.getZ(i))
    const du1 = uv.getX(i + 1) - uv.getX(i), dv1 = uv.getY(i + 1) - uv.getY(i)
    const du2 = uv.getX(i + 2) - uv.getX(i), dv2 = uv.getY(i + 2) - uv.getY(i)
    const det = du1 * dv2 - du2 * dv1
    const f = Math.abs(det) > 1e-12 ? 1 / det : 0
    t.copy(e1).multiplyScalar(dv2).addScaledVector(e2, -dv1).multiplyScalar(f)
    for (let k = 0; k < 3; k++) {
      n.set(nor.getX(i + k), nor.getY(i + k), nor.getZ(i + k))
      // Gram-Schmidt against the corner's normal.
      const v = t.clone().addScaledVector(n, -n.dot(t))
      if (v.lengthSq() < 1e-12) v.set(1, 0, 0)
      v.normalize()
      out.set([v.x, v.y, v.z, 1], (i + k) * 4)
    }
  }
  geo.setAttribute('tangent', new BufferAttribute(out, 4))
}

/** A copy of a mesh for a path scene: same geometry, placed by its world matrix. */
function proxy(mesh: Mesh, material: MeshPhysicalMaterial | MeshStandardMaterial): Mesh {
  const m = new Mesh(mesh.geometry, material)
  m.matrixAutoUpdate = false
  mesh.updateWorldMatrix(true, false)
  m.matrix.copy(mesh.matrixWorld)
  m.matrixWorld.copy(mesh.matrixWorld)
  return m
}

const DIRECT = new Vector3()

/**
 * The lights as the path tracer takes them. A far light becomes a disc at a
 * great distance whose apparent size gives the soft shadow; its brightness is
 * set so the light reaching the objects matches the directional light's.
 */
function pathLights(rig: PathRig): Light[] {
  const out: Light[] = []
  const far = rig.radius * 30
  for (const l of rig.lights) {
    const src = l.light
    if (!src.visible || src.intensity <= 0) continue
    // Up from the root: before the layer's first raster render, parents and targets are not placed yet.
    src.updateWorldMatrix(true, true)
    ;(src as Light & { target?: Object3D }).target?.updateWorldMatrix(true, true)
    if (l.kind === 'far' || l.kind === 'sun') {
      const d = src as DirectionalLight
      DIRECT.setFromMatrixPosition(d.matrixWorld).sub(new Vector3().setFromMatrixPosition(d.target.matrixWorld)).normalize()
      if (l.spread <= 0.0005) {
        const hard = new DirectionalLight(d.color, d.intensity)
        hard.position.copy(rig.centre).addScaledVector(DIRECT, far)
        hard.target.position.copy(rig.centre)
        hard.updateMatrixWorld(true)
        hard.target.updateMatrixWorld(true)
        out.push(hard)
        continue
      }
      const r = far * Math.tan(Math.min(l.spread, 1.2))
      const disc = new ShapedAreaLight(d.color, 1, r * 2, r * 2)
      disc.isCircular = true
      disc.position.copy(rig.centre).addScaledVector(DIRECT, far)
      disc.lookAt(rig.centre)
      // Irradiance E from a disc of radiance L and area A at distance D is L A / D^2; a directional light's is its intensity.
      const area = Math.PI * r * r
      disc.intensity = (d.intensity * far * far) / area
      disc.updateMatrixWorld(true)
      out.push(disc)
    } else if (l.kind === 'spot') {
      const spot = new PhysicalSpotLight(src.color, src.intensity)
      const live = src as unknown as { angle: number; penumbra: number; decay: number; distance: number; target: Light }
      spot.angle = live.angle
      spot.penumbra = live.penumbra
      spot.decay = live.decay
      spot.distance = live.distance
      spot.radius = Math.max(0, l.spread)
      spot.position.setFromMatrixPosition(src.matrixWorld)
      spot.target.position.setFromMatrixPosition(live.target.matrixWorld)
      spot.updateMatrixWorld(true)
      spot.target.updateMatrixWorld(true)
      out.push(spot)
    } else if (l.kind === 'point') {
      const p = src as PointLight
      const point = new PointLight(p.color, p.intensity, p.distance, p.decay)
      point.position.setFromMatrixPosition(src.matrixWorld)
      point.updateMatrixWorld(true)
      out.push(point)
    } else if (l.kind === 'area') {
      const a = src as RectAreaLight
      const panel = new RectAreaLight(a.color, a.intensity, a.width, a.height)
      panel.matrixAutoUpdate = false
      panel.matrix.copy(a.matrixWorld)
      panel.matrixWorld.copy(a.matrixWorld)
      out.push(panel)
    }
  }
  // The tracer sorts its lights by uuid, and three makes those at random: the order (and with the
  // fixed noise sequence, the picture) would change from run to run. Name them in order instead.
  out.forEach((l, i) => (l.uuid = `sxpaint-light-${String(i).padStart(4, '0')}`))
  return out
}

function sceneOf(rig: PathRig, parts: Mesh[], lights: Light[], withEnvironment = true): Scene {
  const s = new Scene()
  for (const p of parts) s.add(p)
  for (const l of lights) s.add(l)
  s.background = null
  s.environment = withEnvironment ? rig.environment : null
  s.environmentRotation.copy(rig.envRotation)
  s.environmentIntensity = rig.envIntensity
  return s
}

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`

/** How much light the objects take from the floor: 1 - shadow / plain, times the ground's darkness (red), where the floor is seen (green). */
const shadePass = new ShaderMaterial({
  uniforms: { tShadow: { value: null as Texture | null }, tPlain: { value: null as Texture | null }, uPlainTexel: { value: new Vector2() }, uGround: { value: 0 } },
  vertexShader: VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tShadow, tPlain;
    uniform vec2 uPlainTexel;
    uniform float uGround;
    varying vec2 vUv;
    float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
    void main() {
      vec4 s = texture2D(tShadow, vUv);
      // The floor's own light is smooth; a few taps hide the low resolution.
      float u = 0.0;
      for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) u += lum(texture2D(tPlain, vUv + vec2(float(x), float(y)) * uPlainTexel).rgb);
      u /= 9.0;
      float lit = u > 1e-6 ? clamp(lum(s.rgb) / max(s.a, 1e-4) / u, 0.0, 1.0) : 1.0;
      gl_FragColor = vec4(uGround * (1.0 - lit) * s.a, s.a, 0.0, 1.0);
    }`,
  blending: NoBlending,
  depthTest: false,
  depthWrite: false
})

const blurPass = new ShaderMaterial({
  uniforms: { tSrc: { value: null as Texture | null }, uStep: { value: new Vector2() } },
  vertexShader: VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tSrc;
    uniform vec2 uStep;
    varying vec2 vUv;
    void main() {
      vec2 c = texture2D(tSrc, vUv).rg * 0.227027;
      c += (texture2D(tSrc, vUv + uStep * 1.3846).rg + texture2D(tSrc, vUv - uStep * 1.3846).rg) * 0.316216;
      c += (texture2D(tSrc, vUv + uStep * 3.2308).rg + texture2D(tSrc, vUv - uStep * 3.2308).rg) * 0.070270;
      gl_FragColor = vec4(c, 0.0, 1.0);
    }`,
  blending: NoBlending,
  depthTest: false,
  depthWrite: false
})

/** The objects over the black drop shadow, premultiplied. */
const compositePass = new ShaderMaterial({
  uniforms: { tMain: { value: null as Texture | null }, tShade: { value: null as Texture | null }, uShadow: { value: 0 } },
  vertexShader: VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tMain, tShade;
    uniform float uShadow;
    varying vec2 vUv;
    void main() {
      vec4 m = texture2D(tMain, vUv);
      // Next to an object the blur took in the hidden floor under it, which has no shadow of its own: that is
      // divided out, or a light seam runs around the object. Further under it the shadow fades away.
      vec2 s = uShadow > 0.5 ? texture2D(tShade, vUv).rg : vec2(0.0, 1.0);
      float shade = s.r / max(s.g, 0.25);
      gl_FragColor = vec4(m.rgb, m.a + (1.0 - m.a) * clamp(shade, 0.0, 1.0));
    }`,
  blending: NoBlending,
  depthTest: false,
  depthWrite: false
})

/**
 * Smooths what grain is left, keeping edges: neighbours count less the more
 * their colour differs (a bilateral filter on the finished picture).
 */
const denoisePass = new ShaderMaterial({
  uniforms: { tSrc: { value: null as Texture | null }, uTexel: { value: new Vector2() }, uSigma: { value: 1.6 }, uThreshold: { value: 0.09 } },
  vertexShader: VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tSrc;
    uniform vec2 uTexel;
    uniform float uSigma, uThreshold;
    varying vec2 vUv;
    void main() {
      vec4 c = texture2D(tSrc, vUv);
      vec4 sum = vec4(0.0);
      float total = 0.0;
      for (int y = -3; y <= 3; y++) {
        for (int x = -3; x <= 3; x++) {
          vec2 d = vec2(float(x), float(y));
          vec4 s = texture2D(tSrc, vUv + d * uTexel);
          vec4 diff = s - c;
          float w = exp(-dot(d, d) / (2.0 * uSigma * uSigma)) * exp(-dot(diff, diff) / (2.0 * uThreshold * uThreshold));
          sum += s * w;
          total += w;
        }
      }
      gl_FragColor = sum / total;
    }`,
  blending: NoBlending,
  depthTest: false,
  depthWrite: false
})

const quad = new FullScreenQuad(compositePass)

function halfTarget(w: number, h: number): WebGLRenderTarget {
  return new WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
    type: HalfFloatType, format: RGBAFormat, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: false, generateMipmaps: false
  })
}

/** A target the denoiser's guides are drawn into. */
const guideTarget = (w: number, h: number): WebGLRenderTarget =>
  new WebGLRenderTarget(w, h, { type: HalfFloatType, format: RGBAFormat, samples: 4, depthBuffer: true, generateMipmaps: false })

/** How many shifted looks a guide is averaged from. */
const GUIDE_LOOKS = 16
const sharePass = new ShaderMaterial({
  uniforms: { tSrc: { value: null as Texture | null }, uShare: { value: 1 } },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: 'uniform sampler2D tSrc; uniform float uShare; varying vec2 vUv; void main() { gl_FragColor = texture2D(tSrc, vUv) * uShare; }',
  blending: CustomBlending, blendSrc: OneFactor, blendDst: OneFactor, blendSrcAlpha: OneFactor, blendDstAlpha: OneFactor,
  depthTest: false, depthWrite: false, toneMapped: false
})

interface Buffers {
  w: number
  h: number
  comp: WebGLRenderTarget
  shadeA: WebGLRenderTarget
  shadeB: WebGLRenderTarget
  /** The finished picture before the denoise, output size. */
  ldr: WebGLRenderTarget | null
}

let buffers: Buffers | null = null

/** The last native denoise: which engine ran and how long it took, ms (render_3d reports it). */
export let lastDenoise: { engine: string; ms: number } | null = null

/** Samples the denoiser's hints are averaged from in the native core. */
const NATIVE_GUIDES = 32

/** What traced last: the card's name for the native core, or null for WebGL (render_3d reports it). */
export let lastTracer: string | null = null
/** Samples before a refining picture is first shown without its grain. */
const SOFT_FROM = 8
/** Whether pictures can follow what someone is moving: the last one was made by the native core, and it still works. */
export const canFollow = (): boolean => !!lastTracer && nativeFailures < NATIVE_TRIES && nativeOptions.tracer

/** Triangles the browser's tracer takes of a graph's copies: it has to have each of them as a mesh. */
const SPREAD_MOST = 3_000_000

/** Copies as meshes of their own, for the tracer that knows none. Past the limit every so many are left out. */
function spread(meshes: PathRig['meshes']): PathRig['meshes'] {
  if (!meshes.some((m) => m.copies)) return meshes
  const total = meshes.reduce((n, m) => n + (m.copies ? (m.copies.length / 16) * ((m.mesh.geometry.index?.count ?? 0) / 3) : 0), 0), step = Math.max(1, Math.ceil(total / SPREAD_MOST))
  return meshes.flatMap(({ copies, tints, ...m }) => {
    if (!copies) return [m]
    const looks = new Map<string, MeshPhysicalMaterial>(), out: PathRig['meshes'] = []
    for (let i = 0; i < copies.length / 16; i += step) {
      const mesh = new Mesh(m.mesh.geometry)
      mesh.matrixAutoUpdate = false
      mesh.matrix.fromArray(copies, i * 16).premultiply(m.mesh.matrixWorld)
      mesh.matrixWorld.copy(mesh.matrix)
      let material = m.material
      if (tints) {
        // A material for each colour, and there can't be endlessly many.
        const c = [0, 1, 2].map((k) => Math.round(Math.sqrt(Math.max(0, Math.min(1, tints[i * 3 + k]))) * 7) / 7), key = c.join()
        material = looks.get(key) ?? m.material.clone()
        if (!looks.has(key)) {
          material.userData = m.material.userData
          material.color.multiply(new Color(c[0] ** 2, c[1] ** 2, c[2] ** 2))
          looks.set(key, material)
        }
      }
      out.push({ ...m, mesh, material })
    }
    return out
  })
}

/** Failures of the native tracer this session: after a few, WebGL keeps the work. */
let nativeFailures = 0
const NATIVE_TRIES = 3

/** A picture traced by the native core: its samples, and its lanes as they were last read. */
interface NativeRun {
  samples: number
  done: boolean
  main: DataTexture | null
  shadow: DataTexture | null
  plain: DataTexture | null
  /** Samples in the pictures above. */
  read: number
  /** When they were read, and how long that took, ms. */
  at: number
  took: number
}

function ensureBuffers(w: number, h: number): Buffers {
  if (buffers && buffers.w === w && buffers.h === h) return buffers
  if (buffers) for (const t of [buffers.comp, buffers.shadeA, buffers.shadeB, buffers.ldr]) t?.dispose()
  const sw = Math.max(1, Math.floor(w * 0.5)), sh = Math.max(1, Math.floor(h * 0.5))
  buffers = { w, h, comp: halfTarget(w, h), shadeA: halfTarget(sw, sh), shadeB: halfTarget(sw, sh), ldr: null }
  return buffers
}

/** 1 as a half float. */
const HALF_ONE = 0x3c00

/** Time a frame spends sending pictures to the graphics card before the first sample, ms. */
const PICTURE_BUDGET_MS = 12

/**
 * One path-traced picture. Make one per change to the scene; await trace()
 * until it is done (or call finish() to trace everything now), then draw().
 */
export class PathRender {
  private built = false
  /** Whether the shaders and pictures are in place and the first real sample can start. */
  private warmed = false
  private preparing: Promise<boolean> | null = null
  /** Counts the times the scene was handed over, so a preparation that was overtaken stops. */
  private builds = 0
  private resets = resetCount()
  private disposed = false
  private useFloor = false
  private groundOpacity = 0
  /** Lights made for the tracers, freed with the render. */
  private made: Light[] = []
  /** Subsurface fogs made for the tracers, freed with the render. */
  private fogs: Mesh[] = []
  /** The camera and meshes of the last build: the guide passes for the native denoise draw them again. */
  private camera: PerspectiveCamera | null = null
  private traced: PathRig['meshes'] = []
  /** Red where glass is seen, once it was asked for. */
  private room: Room = NO_ROOM
  /** The guides are traced: there is clear glass, or a lens. */
  private traceGuides = false
  /** The picture and its number of samples, put aside while the tracer draws the guides. */
  private kept: { target: WebGLRenderTarget; samples: number } | null = null
  private glassAt: WebGLRenderTarget | null = null
  /** The finished picture denoised in the native core (linear, trace size), once polish() has run. */
  private clean: DataTexture | null = null
  private polishing: Promise<boolean> | null = null
  /** Set while the native core traces this picture. */
  private native: NativeRun | null = null
  /** The native core can't, or must not, trace this one. */
  private webgl = false
  /** Which denoiser made `clean` ('oidn' or 'built-in') and how long it took. */
  denoisedBy: { engine: string; ms: number } | null = null

  constructor(
    private r: WebGLRenderer,
    private rig: () => PathRig,
    readonly settings: PathSettings,
    /** Size the tracers render at, px. */
    private w: number,
    private h: number
  ) {}

  get target(): number {
    return Math.max(1, Math.round(this.settings.samples))
  }

  /** Samples traced so far. */
  get samples(): number {
    if (!this.built || owner !== this) return 0
    if (this.native) return this.native.samples
    if (!tracers) return 0
    return this.kept?.samples ?? tracers.main.samples
  }

  get done(): boolean {
    if (!this.built || owner !== this) return false
    // Done once the last sample is here to be drawn.
    if (this.native) return this.native.done && this.native.read >= this.target
    if (!tracers || this.samples < this.target) return false
    return !this.useFloor || (tracers.shadow.samples >= 1.5 * this.samples && tracers.plain.samples >= 4 * this.samples)
  }

  /** Samples in the picture draw() shows: the native core's are fetched now and then. */
  get shown(): number {
    return this.native ? this.native.read : this.samples
  }

  private cleaning = false

  /** Another render took the tracers; this one starts over when it gets them back. */
  get waiting(): boolean {
    return !!owner && owner !== this && !owner.disposed && (!owner.done || owner.cleaning)
  }

  /** Takes the tracers and hands them the scene now. */
  private build(): void {
    for (const { lane, scene, camera, pictures } of this.assemble()) {
      pictures?.()
      setTracerRoom(lane.t, this.room)
      lane.setScene(scene(), camera)
    }
    this.ready()
  }

  /** Takes the tracers from whoever has them. What they held is gone. */
  private claim(): void {
    owner = this
    this.dropNative()
    this.builds++
    this.built = false
    this.warmed = false
  }

  /** The same a step at a time, with large scenes prepared in a worker. False when another render took the tracers meanwhile. */
  private async buildSoon(): Promise<boolean> {
    this.claim()
    const claimed = this.builds
    await tracersSoon(this.r)
    if (owner !== this || this.disposed || this.builds !== claimed) return false
    const rig = this.rig()
    for (const { mesh, material } of rig.meshes) {
      if (!needsTangents(material) || mesh.geometry.getAttribute('tangent')) continue
      ensureTangents(mesh.geometry)
      await breathe()
      if (owner !== this || this.disposed || this.builds !== claimed) return false
    }
    const jobs = this.assemble(rig), build = this.builds
    const mine = (): boolean => owner === this && !this.disposed && this.builds === build
    for (const { lane, scene, camera, pictures, triangles } of jobs) {
      // Each of these is some tens of milliseconds for a large scene.
      await breathe()
      if (!mine()) return false
      pictures?.()
      setTracerRoom(lane.t, this.room)
      if (!(await lane.setSceneSoon(scene(), camera, triangles, mine))) return false
    }
    this.ready()
    return true
  }

  private ready(): void {
    const t = tracers!
    const heavy = this.fogs.length > 0
    t.main.begin(heavy)
    if (this.useFloor) {
      t.shadow.begin(false)
      t.plain.begin(false)
    }
    this.built = true
    holdVideo('path tracer', this.lanes(t).reduce((n, l) => n + l.bytes(), 0) + this.w * this.h * 8 * 2.5)
  }

  /** The tracers this picture needs. */
  private lanes(t: Tracers): Lane[] {
    return this.useFloor ? [t.main, t.shadow, t.plain] : [t.main]
  }

  /** What both tracers start from: whose turn it is, the lights, the camera of the asked-for part, and nothing left of the last picture. */
  private frame(given: PathRig): { rig: PathRig; camera: PerspectiveCamera; bounces: number } {
    const rig = pathProbe.change?.(given) ?? given
    this.claim()
    this.useFloor = !!rig.floor && rig.groundOpacity > 0.001
    this.groundOpacity = rig.groundOpacity
    for (const l of this.made) l.dispose()
    this.made = pathLights(rig)
    for (const f of this.fogs) {
      f.geometry.dispose()
      ;(f.material as FogVolumeMaterial).dispose()
    }
    this.fogs = []
    const bounces = Math.max(1, Math.min(16, Math.round(this.settings.bounces)))
    const g = this.settings.region
    let camera = rig.camera
    if (g) {
      camera = rig.camera.clone()
      // It takes the shape of the picture from the full size given here.
      const H = 10000, W = H * rig.camera.aspect
      camera.setViewOffset(W, H, g.x * W, g.y * H, g.w * W, g.h * H)
      camera.updateProjectionMatrix()
    }
    this.kit?.dispose()
    this.room = rig.room ?? NO_ROOM
    if (rig.lens) {
      const eye = new PhysicalCamera()
      eye.copy(camera as PhysicalCamera)
      // The tracer takes the opening in thousandths, all the way across.
      eye.bokehSize = rig.lens.radius * 2000
      eye.focusDistance = rig.lens.focus
      eye.apertureBlades = 0
      eye.anamorphicRatio = 1
      camera = eye
    }
    this.kept?.target.dispose()
    this.kept = null
    this.traceGuides = this.settings.denoise && nativeOptions.denoise && (!!rig.lens || rig.meshes.some(({ material: m }) => isClear(m as MeshPhysicalMaterial)))
    this.camera = camera
    this.traced = rig.meshes
    if (pathProbe.on) Object.assign(pathProbe, { rig, lights: this.made, camera: camera.clone(), bounces, size: [this.w, this.h], light: null, from: 0, to: 0, by: 'webgl' })
    this.glassAt?.dispose()
    this.glassAt = null
    if (this.clean) {
      this.clean.dispose()
      this.clean = null
    }
    this.polishing = null
    return { rig, camera, bounces }
  }

  /** Hands the scene to the native core. False when another render took over meanwhile; throws when the core can't. */
  private async buildNative(card: string): Promise<boolean> {
    this.claim()
    const claimed = this.builds, given = this.rig()
    for (const { mesh, material } of given.meshes) {
      if (!needsTangents(material) || mesh.geometry.getAttribute('tangent')) continue
      ensureTangents(mesh.geometry)
      await breathe()
      if (owner !== this || this.disposed || this.builds !== claimed) return false
    }
    const { rig, camera, bounces } = this.frame(given), build = this.builds
    const mine = (): boolean => owner === this && !this.disposed && this.builds === build
    const run: NativeRun = { samples: 0, done: false, main: null, shadow: null, plain: null, read: 0, at: 0, took: 0 }
    const region = this.settings.region
    const scene = (lane: LaneNo, scale: number, parts: NativePart[], most: number): Promise<boolean> => sendScene(this.r, {
      lane, parts, rig, camera, region, bounces: most, view: this.settings.sharpFor ?? { w: this.w, h: this.h }, steady: this.settings.live || this.settings.soft,
      w: Math.max(1, Math.floor(this.w * scale)), h: Math.max(1, Math.floor(this.h * scale)),
      guides: lane === 0 && (this.settings.live || (this.settings.denoise && nativeOptions.denoise)) ? NATIVE_GUIDES : 0
    }, this.made, mine)
    if (!(await scene(0, 1, rig.meshes, bounces))) return false
    if (this.useFloor && rig.floor) {
      const white = new MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 }), floor = { mesh: rig.floor, material: white }
      // As for WebGL's tracers in assemble(): the objects block and bounce light, but the camera sees through them.
      if (!(await scene(1, 0.5, [...rig.meshes.map((m) => ({ ...m, matte: true })), floor], Math.min(bounces, 3)))) return false
      if (!(await scene(2, 0.125, [floor], 2))) return false
    } else await Promise.all([dropLane(1), dropLane(2)])
    if (!mine()) return false
    this.native = run
    this.built = true
    this.warmed = true
    lastTracer = card
    if (pathProbe.on) Object.assign(pathProbe, { by: 'native', from: performance.now() })
    return true
  }

  /** Traces in the native core for a while and fetches the picture when it is due. */
  private async traceNative(run: NativeRun, ms: number, show: boolean): Promise<void> {
    const mine = (): boolean => owner === this && !this.disposed && this.native === run
    if (!run.done) {
      const s = await traceFor(ms, this.target)
      if (!mine()) return
      run.samples = s.samples
      run.done = s.done
      if (run.done && pathProbe.on) pathProbe.to = performance.now()
    }
    // Fetching takes as long as many samples on a large picture, so it gets a small share of the time.
    const soft = !!this.settings.soft && this.settings.denoise && nativeOptions.denoise
    // A picture of very few samples has no fine detail left once its grain is out.
    const due = show && run.samples > run.read && (run.read ? performance.now() - run.at > Math.max(120, run.took * 8) : !soft || run.samples >= SOFT_FROM)
    if (!run.done && !due) return
    const start = performance.now()
    const [main, shadow, plain] = [await (this.settings.live || (soft && !run.done) ? readLane(0, 'clean', this.seeThrough()) : readLane(0)), this.useFloor ? await readLane(1) : null, this.useFloor ? await readLane(2) : null]
    if (!mine()) return
    run.main = laneTexture(main, run.main)
    if (shadow) run.shadow = laneTexture(shadow, run.shadow)
    if (plain) run.plain = laneTexture(plain, run.plain)
    run.read = run.samples
    run.at = performance.now()
    run.took = run.at - start
    if (pathProbe.on && run.done) pathProbe.light = { w: main.w, h: main.h, data: Float32Array.from(main.data, DataUtils.fromHalfFloat) }
  }

  /** Whether anything in it lets the canvas show through: its coverage is as grainy as its light. */
  private seeThrough(): boolean {
    return this.traced.some(({ material: m }) => m.transparent || (m as MeshPhysicalMaterial).transmission > 0)
  }

  private dropNative(): void {
    for (const t of [this.native?.main, this.native?.shadow, this.native?.plain]) t?.dispose()
    this.native = null
  }

  /**
   * Everything the tracers need for the scene as it is now, up to handing it
   * over. The scenes are put together one by one when their turn comes: they
   * share their lights, and a light can only be in one scene at a time.
   */
  private assemble(given = this.rig()): { lane: Lane; scene: () => Scene; camera: PerspectiveCamera; pictures?: () => void; triangles: number }[] {
    const t = getTracers(this.r)
    const { rig, camera, bounces } = this.frame({ ...given, meshes: spread(given.meshes) })
    const lights = this.made
    for (const { mesh, material, whole } of rig.meshes) {
      const fog = material.userData.sss as SssFog | undefined
      const made = fog && whole !== null ? fogOf(whole ?? mesh, fog) : null
      if (made) this.fogs.push(made)
    }

    // Only the asked-for part of the frame is traced (in the tracer's own terms: from the bottom left).
    // The tracer draws the camera's whole view into the subframe, so the camera looks at that part alone.
    const all = [t.main.t, t.shadow.t, t.plain.t]
    for (const tr of all) {
      tr._pathTracer.setSize(Math.max(1, Math.floor(this.w * tr.renderScale)), Math.max(1, Math.floor(this.h * tr.renderScale)))
    }
    const g = this.settings.region
    for (const tr of all) {
      if (g) tr._pathTracer._subframe.set(g.x, 1 - g.y - g.h, g.w, g.h)
      else tr._pathTracer._subframe.set(0, 0, 1, 1)
    }
    allowGuides(t.main.t, this.traceGuides)
    const parts = rig.meshes.map(({ mesh, material }) => {
      if (needsTangents(material)) ensureTangents(mesh.geometry)
      return proxy(mesh, material)
    })
    parts.push(...this.fogs)
    const triangles = parts.reduce((n, p) => n + (p.geometry.index?.count ?? p.geometry.getAttribute('position')?.count ?? 0) / 3, 0)
    t.main.t.bounces = bounces
    const jobs: ReturnType<PathRender['assemble']> = [{
      lane: t.main, scene: () => sceneOf(rig, parts, lights), camera, triangles,
      pictures: () => viewPictures(t.main.t, parts, camera, this.w * (g?.w ?? 1), this.h * (g?.h ?? 1))
    }]

    if (this.useFloor && rig.floor) {
      const white = new MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 })
      // The objects still block and bounce light, but the camera sees through them to the floor.
      const ghosts = rig.meshes.map(({ mesh, material }) => {
        const m = material.clone() as MeshPhysicalMaterial & { matte: boolean }
        m.matte = true
        m.userData = material.userData
        // The floor pass has no fogs: a subsurface object stands there as a solid of its colour.
        const fog = material.userData.sss as SssFog | undefined
        if (fog) {
          m.transmission = 0
          m.color.copy(fog.look)
        }
        return proxy(mesh, m)
      })
      const plainFloor = rig.floor, floor = proxy(plainFloor, white)
      // The floor's light is soft: a few bounces carry nearly all of it.
      t.shadow.t.bounces = Math.min(bounces, 3)
      jobs.push({
        lane: t.shadow, scene: () => sceneOf(rig, [...ghosts, floor], lights), camera, triangles,
        pictures: () => viewPictures(t.shadow.t, ghosts, camera, this.w, this.h)
      })
      t.plain.t.bounces = 2
      jobs.push({ lane: t.plain, scene: () => sceneOf(rig, [proxy(plainFloor, white)], lights), camera, triangles: 2 })
    }
    return jobs
  }

  /**
   * Traces for up to `ms`, a slice at a time, while the window goes on
   * answering. Resolves false when it could not: another render holds the
   * tracers, or took them. Rejects with a ContextLostError when the graphics
   * card was reset. `show`: someone watches it refine, so draw() needs the
   * picture along the way (`shown` says how far it is).
   */
  async trace(ms: number, show = false): Promise<boolean> {
    if (this.resets !== resetCount()) throw new ContextLostError()
    if (this.disposed || this.waiting) return false
    gpuGate(this.r).alive()
    if (owner !== this || !this.built || !this.warmed) {
      this.preparing ??= this.prepare().finally(() => (this.preparing = null))
      if (!(await this.preparing)) return false
    }
    const mine = (): boolean => owner === this && !this.disposed && this.built && this.warmed
    if (this.native) {
      try {
        await this.traceNative(this.native, ms, show)
      } catch (err) {
        if (!mine()) return false
        this.noNative(err)
        return this.trace(ms, show)
      }
      return mine()
    }
    const until = performance.now() + ms
    while (mine() && !this.done && performance.now() < until) await gpuGate(this.r).slice((room) => mine() && this.fill(room))
    if (pathProbe.on && mine() && this.done && !pathProbe.to) {
      const from = tracers!.main.t.target, data = new Float32Array(from.width * from.height * 4)
      // Reading waits for the card, so the time is that of the finished work.
      this.r.readRenderTargetPixels(from, 0, 0, from.width, from.height, data)
      pathProbe.to = performance.now()
      pathProbe.light = { w: from.width, h: from.height, data }
    }
    return mine()
  }

  /** Builds the scene, waits for the shaders in the background, and sends the pictures. */
  private async prepare(): Promise<boolean> {
    // What other programs hold of the card changes; the pictures are sized by what is left.
    void readHardware()
    const card = this.webgl || nativeFailures >= NATIVE_TRIES ? null : await nativeTracer()
    if (this.disposed) return false
    if (card) {
      try {
        return await this.buildNative(card)
      } catch (err) {
        if (owner !== this || this.disposed) return false
        this.noNative(err)
      }
    }
    lastTracer = null
    if (!(await this.buildSoon())) return false
    const t = tracers!, build = this.builds
    const mine = (): boolean => owner === this && !this.disposed && this.builds === build && !this.warmed
    const parts = this.lanes(t).map((l) => l.compile())
    // Each is asked every time: what waits to be asked is not done.
    if (!(await compiled(this.r, () => parts.map((ready) => ready()).every(Boolean), mine))) return false
    // And what the finished picture is put together with, while it is traced.
    const b = ensureBuffers(this.w, this.h)
    warmPasses(this.r, this.useFloor ? [shadePass, blurPass, compositePass] : [compositePass], b.comp)
    warmResolve(this.r, this.settings.bloom > 0)
    if (this.settings.denoise && nativeOptions.denoise && !this.traceGuides) this.guideKit().warm()
    // The scene's pictures go to the graphics card first, a few at a time when they are large.
    for (const [lane, budget] of [[t.main, true], [t.shadow, this.useFloor]] as const) {
      for (let left = budget; left; ) {
        await gpuGate(this.r).slice((room) => room.draw('pictures', limits().gpuSliceMs, () => (left = mine() && !loadPictures(lane.t, PICTURE_BUDGET_MS))))
        if (!mine()) return false
      }
    }
    await pause(Math.max(0, ...this.lanes(t).map((l) => l.unsettled)))
    if (!mine()) return false
    for (const lane of this.lanes(t)) {
      await gpuGate(this.r).slice((room) => mine() && lane.warm(room))
      if (!mine()) return false
    }
    this.start(t)
    return true
  }

  /** The native core gave up on this picture: WebGL starts it over. */
  private noNative(err: unknown): void {
    nativeFailures++
    console.warn('[path] the native tracer failed, WebGL takes over:', cleanIpcError(err))
    void nativeTracer(true)
    this.webgl = true
    this.dropNative()
    this.built = false
    this.warmed = false
  }

  /** From here on every draw counts. */
  private start(t: Tracers): void {
    for (const lane of this.lanes(t)) lane.restart()
    restartRandom(t)
    this.warmed = true
    if (pathProbe.on) pathProbe.from = performance.now()
  }

  /** Traces every remaining sample now, without handing back control (the desktop still gets its turns). */
  finish(): void {
    if (this.disposed) return
    const gate = gpuGate(this.r)
    gate.alive()
    if (this.done) return
    if (this.native) {
      // The core answers later, and this can't wait.
      this.webgl = true
      this.dropNative()
      this.built = false
    }
    if (owner !== this || !this.built) this.build()
    const t = tracers!
    if (!this.warmed) {
      // The shaders compile in the background; when the picture is needed now, the first draw waits for them.
      while (!loadPictures(t.main.t, PICTURE_BUDGET_MS) || (this.useFloor && !loadPictures(t.shadow.t, PICTURE_BUDGET_MS))) gate.waitNow()
      for (const lane of this.lanes(t)) gate.sliceSync((room) => lane.warm(room))
      this.start(t)
    }
    while (!this.done) gate.sliceSync((room) => this.fill(room))
  }

  /** Draws as much as the slice has room for. */
  private fill(room: SliceRoom): void {
    while (!this.done && this.next(tracers!).draw(room, seeded));
  }

  /**
   * Whose turn it is. The floor's tracers are far cheaper (a quarter and a
   * sixty-fourth of the pixels), and their ratio is what shows as grain on the
   * canvas, so they take one and a half and four samples for each of the main
   * tracer's. All draw on one random sequence, so the order is part of the picture.
   */
  private next(t: Tracers): Lane {
    const n = t.main.samples
    if (!t.main.midway && this.useFloor) {
      if (t.shadow.samples < 1.5 * n) return t.shadow
      if (t.plain.samples < 4 * n) return t.plain
    }
    return t.main
  }

  /**
   * Draws the picture so far into the renderer's own canvas, `outW` x `outH`.
   * The denoise runs once the last sample is in.
   */
  draw(outW: number, outH: number): void {
    if (!this.built || owner !== this) return
    const r = this.r, n = this.native
    if (n ? !n.main : !tracers) return
    const lit = n ? { main: n.main!, shadow: n.shadow, plain: n.plain } : { main: tracers!.main.t.target.texture, shadow: tracers!.shadow.t.target.texture, plain: tracers!.plain.t.target.texture }
    const b = ensureBuffers(this.w, this.h)
    const autoClear = r.autoClear
    r.autoClear = false

    let shade: Texture | null = null
    if (this.useFloor && lit.shadow && lit.plain) {
      const { width, height } = lit.plain.image as { width: number; height: number }
      shadePass.uniforms.tShadow.value = lit.shadow
      shadePass.uniforms.tPlain.value = lit.plain
      shadePass.uniforms.uPlainTexel.value.set(1 / Math.max(1, width), 1 / Math.max(1, height))
      shadePass.uniforms.uGround.value = this.groundOpacity
      quad.material = shadePass
      r.setRenderTarget(b.shadeA)
      quad.render(r)
      quad.material = blurPass
      // Twice over: the floor's light is the noisiest part and its shadows are soft anyway.
      const passes = [[b.shadeA, b.shadeB, 1, 0], [b.shadeB, b.shadeA, 0, 1], [b.shadeA, b.shadeB, 2, 0], [b.shadeB, b.shadeA, 0, 2]] as const
      for (const [from, to, dx, dy] of passes) {
        blurPass.uniforms.tSrc.value = from.texture
        blurPass.uniforms.uStep.value.set(dx / from.width, dy / from.height)
        r.setRenderTarget(to)
        quad.render(r)
      }
      shade = b.shadeA.texture
    }
    compositePass.uniforms.tMain.value = this.kept?.target.texture ?? lit.main
    compositePass.uniforms.tShade.value = shade
    compositePass.uniforms.uShadow.value = shade ? 1 : 0
    quad.material = compositePass
    r.setRenderTarget(b.comp)
    quad.render(r)

    const denoise = this.settings.denoise && this.done && !this.settings.live
    const look: ResolveOptions = { ...this.settings, lightAlpha: this.glass() }
    if (denoise && this.clean) {
      // Denoised in the native core, before tone mapping.
      resolveLinear(r, this.clean, 1, this.w, this.h, outW, outH, look, null)
    } else if (denoise) {
      if (!b.ldr || b.ldr.width !== outW || b.ldr.height !== outH) {
        b.ldr?.dispose()
        b.ldr = halfTarget(outW, outH)
      }
      resolveLinear(r, b.comp.texture, 1, this.w, this.h, outW, outH, look, b.ldr)
      denoisePass.uniforms.tSrc.value = b.ldr.texture
      denoisePass.uniforms.uTexel.value.set(1 / outW, 1 / outH)
      quad.material = denoisePass
      r.setRenderTarget(null)
      r.setViewport(0, 0, outW, outH)
      r.clear()
      quad.render(r)
    } else {
      resolveLinear(r, b.comp.texture, 1, this.w, this.h, outW, outH, look, null)
    }
    r.setRenderTarget(null)
    r.autoClear = autoClear
  }

  /**
   * Where the picture shows glass, which reflects more light than it covers.
   * A half-clear object is as solid as it was set to be, however bright.
   */
  private glass(): boolean | Texture {
    const clear = (m: Material): boolean => (m as MeshPhysicalMaterial).transmission > 0
    if (!this.traced.some((t) => clear(t.material))) return false
    if (this.traced.every((t) => clear(t.material))) return true
    if (this.glassAt) return this.glassAt.texture
    const scene = new Scene(), made: Material[] = []
    for (const { mesh, material } of this.traced) {
      const flat = new MeshBasicMaterial({ color: clear(material) ? 0xffffff : 0x000000, alphaMap: material.alphaMap ?? null, alphaTest: material.alphaMap ? 0.04 : 0, side: material.side, toneMapped: false })
      made.push(flat)
      scene.add(proxy(mesh, flat as unknown as MeshStandardMaterial))
    }
    this.glassAt = new WebGLRenderTarget(this.w, this.h, { samples: 4, depthBuffer: true, generateMipmaps: false })
    this.drawFlat(scene, this.glassAt)
    for (const m of made) m.dispose()
    return this.glassAt.texture
  }

  /** Draws a scene as the camera of the last build sees it, where the tracer puts it: a region stays in its place. */
  private drawFlat(scene: Scene, target: WebGLRenderTarget): void {
    const r = this.r, clearColor = r.getClearColor(new Color()), clearAlpha = r.getClearAlpha()
    const g = this.settings.region, before = r.getRenderTarget()
    target.viewport.set(0, 0, target.width, target.height)
    r.setRenderTarget(target)
    r.setClearColor(0x000000, 0)
    r.clear(true, true, true)
    if (g) {
      target.viewport.set(g.x * target.width, (1 - g.y - g.h) * target.height, g.w * target.width, g.h * target.height)
      r.setRenderTarget(target)
    }
    r.render(scene, this.camera!)
    r.setRenderTarget(before)
    r.setClearColor(clearColor, clearAlpha)
  }

  /** Whether the native core made it. */
  get byCore(): boolean {
    return !!this.native
  }

  /** Whether a clean picture is on the canvas already, so the last one should wait until its grain is out, too. */
  get softly(): boolean {
    return !!this.native && !!this.settings.soft && this.settings.denoise && nativeOptions.denoise
  }

  /** Whether the picture shown is the native core's denoise. */
  get polished(): boolean {
    return !!this.clean
  }

  /**
   * Denoises the finished picture in the native core, before tone mapping,
   * guided by albedo and normal passes of the same view (Open Image Denoise
   * when it is installed, else the core's own filter). Resolves false when
   * there is no core, or it fails: draw() then keeps the GPU denoise.
   */
  polish(): Promise<boolean> {
    if (this.settings.live || !this.settings.denoise || !nativeOptions.denoise || !this.done || this.disposed) return Promise.resolve(false)
    this.polishing ??= (() => {
      // Its samples have to stay until the grain is out: whoever takes the tracers now would make it start over.
      this.cleaning = true
      return this.runPolish().catch((err) => {
        console.warn('[path] native denoise failed:', (err as Error).message)
        return false
      }).finally(() => (this.cleaning = false))
    })()
    return this.polishing
  }

  private async runPolish(): Promise<boolean> {
    const st = await nativeStatus()
    if (!st?.installed || this.disposed || owner !== this || !(this.native || tracers) || !this.camera) return false
    const r = this.r
    // The linear composite at trace size: what draw() resolves.
    this.draw(this.w, this.h)
    const b = ensureBuffers(this.w, this.h)
    const w = b.comp.width, h = b.comp.height
    const [color, guides] = this.native ? await Promise.all([readHalfSoon(r, b.comp), this.nativeGuides()]) : this.traceGuides ? [await readHalfSoon(r, b.comp), await this.tracedGuides(w, h)] : await Promise.all([readHalfSoon(r, b.comp), this.guides(w, h)])
    if (this.disposed) return false
    const { albedo, normal } = guides
    const res = await nativeDenoise({ width: w, height: h, color, albedo, normal, hdr: true })
    if (this.disposed) return false
    let ms = res.ms
    if (this.seeThrough()) {
      // The denoiser leaves coverage alone. Through half-clear things that is as grainy as the light, so it goes through as a picture of its own.
      const cover = new Uint16Array(color.length)
      for (let i = 0; i < cover.length; i += 4) {
        cover[i] = cover[i + 1] = cover[i + 2] = color[i + 3]
        cover[i + 3] = HALF_ONE
      }
      const smooth = await nativeDenoise({ width: w, height: h, color: cover, albedo, normal, hdr: false })
      if (this.disposed) return false
      for (let i = 0; i < cover.length; i += 4) res.pixels[i + 3] = Math.max(0, Math.min(1, smooth.pixels[i]))
      ms += smooth.ms
    }
    const tex = new DataTexture(res.pixels, w, h, RGBAFormat, FloatType)
    tex.minFilter = LinearFilter
    tex.magFilter = LinearFilter
    tex.needsUpdate = true
    this.clean?.dispose()
    this.clean = tex
    this.denoisedBy = { engine: res.engine, ms }
    lastDenoise = this.denoisedBy
    return true
  }

  /** What draws the guides for the denoiser; made early, so its shaders compile while the picture is traced. */
  private kit: { warm: () => void; show: (which: 'albedo' | 'normal', target: WebGLRenderTarget) => void; dispose: () => void } | null = null

  private guideKit() {
    if (this.kit) return this.kit
    const r = this.r, camera = this.camera!
    const made: Material[] = []
    const scenes = { albedo: new Scene(), normal: new Scene() }
    for (const { mesh, material } of this.traced) {
      const work = (material.userData.craftFloats as number[] | undefined)?.slice(9)
      const albedo = work ? craftGuide(material, work, 'albedo') : new MeshBasicMaterial({
        color: (material.userData.sss as SssFog | undefined)?.look ?? material.color ?? new Color(1, 1, 1), map: material.map ?? null, alphaMap: material.alphaMap ?? null,
        alphaTest: material.alphaTest || (material.alphaMap ? 0.04 : 0), side: material.side, toneMapped: false
      })
      const normal = work && !material.normalMap ? craftGuide(material, work, 'normal') : new MeshNormalMaterial({ side: material.side, normalMap: material.normalMap ?? null, normalScale: material.normalScale })
      made.push(albedo, normal)
      scenes.albedo.add(proxy(mesh, albedo as unknown as MeshStandardMaterial))
      scenes.normal.add(proxy(mesh, normal as unknown as MeshStandardMaterial))
    }
    this.kit = {
      warm: () => {
        // Compiled for the kind of target they draw into.
        const like = guideTarget(1, 1), before = r.getRenderTarget()
        r.setRenderTarget(like)
        try {
          for (const scene of [scenes.albedo, scenes.normal]) r.compile(scene, camera)
        } finally {
          r.setRenderTarget(before)
          like.dispose()
        }
      },
      show: (which, target) => {
        this.drawFlat(scenes[which], target)
      },
      dispose: () => {
        for (const m of made) m.dispose()
        this.kit = null
      }
    }
    return this.kit
  }

  /** What the native core noted along with the light. */
  private async nativeGuides(): Promise<{ albedo: Uint16Array; normal: Uint16Array }> {
    const albedo = await readLane(0, 'color'), normal = await readLane(0, 'normal')
    return { albedo: albedo.data, normal: normal.data }
  }

  /** The same, traced: through clear glass and through the lens. The picture itself is put aside first. */
  private async tracedGuides(w: number, h: number): Promise<{ albedo: Uint16Array; normal: Uint16Array }> {
    const r = this.r, lane = tracers!.main, out = halfTarget(w, h)
    const copy = (from: Texture, to: WebGLRenderTarget): void => {
      const before = r.getRenderTarget(), autoClear = r.autoClear
      sharePass.uniforms.tSrc.value = from
      sharePass.uniforms.uShare.value = 1
      quad.material = sharePass
      r.autoClear = false
      r.setRenderTarget(to)
      r.clear()
      quad.render(r)
      r.setRenderTarget(before)
      r.autoClear = autoClear
    }
    const keep = halfTarget(lane.t.target.width, lane.t.target.height)
    copy(lane.t.target.texture, keep)
    this.kept = { target: keep, samples: lane.samples }
    const mine = (): boolean => owner === this && !this.disposed && this.built
    const one = async (which: 1 | 2): Promise<Uint16Array> => {
      showGuide(lane.t, which)
      lane.restart()
      while (lane.samples < GUIDE_SAMPLES) {
        await gpuGate(r).slice((room) => { while (mine() && lane.samples < GUIDE_SAMPLES && lane.draw(room, seeded)); })
        if (!mine()) throw new Error('Another render took the tracer.')
      }
      copy(lane.t.target.texture, out)
      return readHalfSoon(r, out)
    }
    try {
      return { albedo: await one(1), normal: await one(2) }
    } finally {
      showGuide(lane.t, 0)
      out.dispose()
    }
  }

  /** Albedo and normal of every traced surface, seen as the tracer sees them (anti-aliased, half floats). */
  private async guides(w: number, h: number): Promise<{ albedo: Uint16Array; normal: Uint16Array }> {
    const one = guideTarget(w, h), sum = halfTarget(w, h), kit = this.guideKit()
    try {
      await this.average(() => kit.show('albedo', one), one, sum)
      const albedo = await readHalfSoon(this.r, sum)
      await this.average(() => kit.show('normal', one), one, sum)
      return { albedo, normal: await readHalfSoon(this.r, sum) }
    } finally {
      kit.dispose()
      one.dispose()
      sum.dispose()
    }
  }

  /**
   * Draws a guide many times, each a part of a pixel aside, and averages them.
   * One look shades each pixel once, so cloth finer than a few pixels comes out
   * as speckle, and the denoiser, which trusts its guides, then keeps the grain.
   */
  private async average(draw: () => void, one: WebGLRenderTarget, sum: WebGLRenderTarget): Promise<void> {
    const r = this.r, camera = this.camera!, g = this.settings.region
    const w = one.width * (g?.w ?? 1), h = one.height * (g?.h ?? 1)
    for (let i = 0; i < GUIDE_LOOKS; i++) {
      const p = camera.projectionMatrix.elements, x = p[8], y = p[9], before = r.getRenderTarget(), autoClear = r.autoClear
      // Evenly spread shifts (the R2 sequence) over one pixel.
      p[8] = x + (2 * (((i * 0.7548777 + 0.5) % 1) - 0.5)) / w
      p[9] = y + (2 * (((i * 0.5698403 + 0.5) % 1) - 0.5)) / h
      try {
        draw()
      } finally {
        p[8] = x
        p[9] = y
      }
      sharePass.uniforms.tSrc.value = one.texture
      sharePass.uniforms.uShare.value = 1 / GUIDE_LOOKS
      quad.material = sharePass
      r.autoClear = false
      r.setRenderTarget(sum)
      if (!i) r.clear()
      quad.render(r)
      r.setRenderTarget(before)
      r.autoClear = autoClear
      if (i % 4 === 3) await breathe()
      if (this.disposed) throw new Error('The render was stopped.')
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.dropNative()
    this.kit?.dispose()
    this.kept?.target.dispose()
    this.kept = null
    this.glassAt?.dispose()
    this.glassAt = null
    this.clean?.dispose()
    this.clean = null
    for (const l of this.made) l.dispose()
    this.made = []
    for (const f of this.fogs) {
      f.geometry.dispose()
      ;(f.material as FogVolumeMaterial).dispose()
    }
    this.fogs = []
    if (owner === this) owner = null
  }
}

/** Frees the tracers and buffers (they are made again by the next path-traced render). */
export function releasePath(): void {
  owner?.dispose()
  owner = null
  if (buffers) for (const t of [buffers.comp, buffers.shadeA, buffers.shadeB, buffers.ldr]) t?.dispose()
  buffers = null
  if (tracers) for (const lane of [tracers.main, tracers.shadow, tracers.plain]) lane.t.dispose()
  tracers = null
  if (making) for (const t of making.made) t.dispose()
  making = null
  holdVideo('path tracer', 0)
  if (lastTracer) void freeTracer().catch(() => {})
}

/**
 * Compiles the path tracer's shader ahead of time, in the background. The very
 * first time on a computer that takes many seconds (the graphics driver keeps
 * the result for later launches), and the first render would wait for it.
 */
export async function warmPath(r: WebGLRenderer): Promise<void> {
  if (tracers?.r === r || !pathSupported(r)) return
  // With the native tracer there, WebGL's is only made if it is ever needed.
  if (await nativeTracer()) return
  await tracersSoon(r)
  const made = getTracers(r), ready = made.main.compile()
  await compiled(r, ready, () => tracers === made).catch(() => {})
}
