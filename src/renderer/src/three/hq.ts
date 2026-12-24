// High-quality render of a 3D layer. Many passes are averaged, each with the
// camera nudged by a fraction of a pixel and the lights moved a little:
//
//   direct   key, fill and rim light with real shadows between parts; the key
//            light wanders over an area, which makes shadow edges soft
//   ambient  sky and reflections, darkened where a point can see little of
//            its surroundings (contact shading), measured by a light that
//            visits every direction around the object
//   ground   the soft shadow on the canvas behind the objects
//
// The sum is kept in linear light, then bright parts bloom and the picture is
// tone mapped once at the end. Sequences are fixed, so a scene always renders
// to the same pixels (no flicker between animation frames).
//
// Each pass is a few separate draws, and those of a heavy scene are cut into
// strips, so the work can be spread over slices of graphics time (slices.ts):
// HqRender.run() for callers that can wait, renderHq() for those that can't.

import {
  AddEquation, Box3, Color, CustomBlending, DataTexture, DoubleSide, HalfFloatType, LinearFilter, MeshLambertMaterial, NoBlending, OneFactor,
  RGBAFormat, ShaderChunk, ShaderMaterial, Sphere, Vector2, Vector3, WebGLRenderTarget,
  type DirectionalLight, type Group, type HemisphereLight, type Light, type Mesh, type MeshStandardMaterial,
  type PerspectiveCamera, type Scene, type Texture, type WebGLRenderer
} from 'three'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import { holdVideo, limits } from './resources'
import { ContextLostError, gpuGate, PartSizer, resetCount, warmPasses, type SliceRoom } from './slices'
import type { LightKind, RenderSettings, ViewTransform } from './types'

/** A light object. Point and spot lights move within `radius` (world px) each pass, a sun turns within `radius` (radians). */
export interface HqLamp {
  light: Light
  kind: LightKind
  radius: number
  /** An area light's shadow stand-in: the panel's half-extents (world px); it moves over the panel each pass. */
  panel?: { u: Vector3; v: Vector3 }
}

/** The parts of a scene the high-quality render drives. */
export interface HqRig {
  scene: Scene
  camera: PerspectiveCamera
  root: Group
  hemi: HemisphereLight
  key: DirectionalLight
  fill: DirectionalLight
  rim: DirectionalLight
  /** Visits every direction to measure how open each point is. */
  dome: DirectionalLight
  /**
   * Visits a narrow cone around the canvas's normal to measure the contact
   * shading on the canvas. (The dome's low directions throw long shadows across
   * the canvas behind the parts, which add up to faint, shifted copies of them.)
   */
  contact: DirectionalLight
  /** Casts the shadow on the canvas. */
  ground: DirectionalLight
  plane: Mesh
  /** Whether the shadow on the canvas is drawn, and how dark. */
  groundShadow: boolean
  groundOpacity: number
  exposure: number
  view: ViewTransform
  lamps: HqLamp[]
}

const BLOOM_LEVELS = 5
/** Largest side of the internal buffers; bigger canvases are rendered at this size and scaled up. */
export const HQ_MAX_SIZE = 3072

interface Targets {
  w: number
  h: number
  direct: WebGLRenderTarget
  ambient: WebGLRenderTarget
  open: WebGLRenderTarget
  sum: WebGLRenderTarget
  /** A render is using them. */
  busy: boolean
}

/** Bloom's buffers, shared by the high-quality and path-traced renders. */
interface BloomTargets {
  w: number
  h: number
  bright: WebGLRenderTarget
  blurA: WebGLRenderTarget[]
  blurB: WebGLRenderTarget[]
}

let targets: Targets | null = null
let bloomTargets: BloomTargets | null = null
let supported: boolean | null = null

function target(w: number, h: number, depth: boolean): WebGLRenderTarget {
  return new WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
    type: HalfFloatType,
    format: RGBAFormat,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: depth,
    stencilBuffer: false,
    generateMipmaps: false
  })
}

function disposeTargets(): void {
  if (targets) freeTargets(targets)
  targets = null
  holdVideo('high quality', 0)
  if (bloomTargets) for (const t of [bloomTargets.bright, ...bloomTargets.blurA, ...bloomTargets.blurB]) t.dispose()
  bloomTargets = null
}

function freeTargets(t: Targets): void {
  for (const x of [t.direct, t.ambient, t.open, t.sum]) x.dispose()
}

/** The buffers for a render, kept for the next one of the same size. A render that starts while another waits its turn gets its own. */
function takeTargets(w: number, h: number): Targets {
  if (targets && !targets.busy) {
    if (targets.w === w && targets.h === h) {
      targets.busy = true
      return targets
    }
    freeTargets(targets)
    targets = null
  }
  const made = { w, h, direct: target(w, h, true), ambient: target(w, h, true), open: target(w, h, true), sum: target(w, h, false), busy: true }
  if (!targets) {
    targets = made
    // Four of half floats, three of them with depth.
    holdVideo('high quality', w * h * (4 * 8 + 3 * 4))
  }
  return made
}

function giveBack(t: Targets): void {
  t.busy = false
  if (t !== targets) freeTargets(t)
}

function ensureBloom(w: number, h: number): BloomTargets {
  if (bloomTargets && bloomTargets.w === w && bloomTargets.h === h) return bloomTargets
  if (bloomTargets) for (const t of [bloomTargets.bright, ...bloomTargets.blurA, ...bloomTargets.blurB]) t.dispose()
  const blurA: WebGLRenderTarget[] = [], blurB: WebGLRenderTarget[] = []
  for (let i = 0; i < BLOOM_LEVELS; i++) {
    const bw = Math.max(2, w >> (i + 1)), bh = Math.max(2, h >> (i + 1))
    blurA.push(target(bw, bh, false))
    blurB.push(target(bw, bh, false))
  }
  bloomTargets = { w, h, bright: target(Math.max(2, w >> 1), Math.max(2, h >> 1), false), blurA, blurB }
  return bloomTargets
}

/** Frees the buffers (they are rebuilt on the next high-quality render). */
export function releaseHq(): void {
  disposeTargets()
}

export function hqSupported(r: WebGLRenderer): boolean {
  if (supported === null) {
    supported = r.capabilities.isWebGL2 !== false && (r.extensions.has('EXT_color_buffer_float') || r.extensions.has('EXT_color_buffer_half_float'))
  }
  return supported
}

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`

// One pass into the running sum.
const combine = new ShaderMaterial({
  uniforms: {
    tDirect: { value: null as Texture | null },
    tAmbient: { value: null as Texture | null },
    tOpen: { value: null as Texture | null },
    uContact: { value: 1 },
    uContactDirect: { value: 0.3 },
    uGround: { value: 0 },
    uGroundContact: { value: 0.4 }
  },
  vertexShader: VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDirect, tAmbient, tOpen;
    uniform float uContact, uContactDirect, uGround, uGroundContact;
    varying vec2 vUv;
    void main() {
      vec4 d = texture2D(tDirect, vUv);
      vec4 a = texture2D(tAmbient, vUv);
      vec4 o = texture2D(tOpen, vUv);
      // The dome light is spread evenly over a sphere, where a fully open point averages 1/4.
      float open = 4.0 * o.r;
      // Sky light is cut by how open the point is; direct light a little too, which seats parts on each other.
      vec3 color = d.rgb * mix(1.0, min(open, 1.6), uContact * uContactDirect) + a.rgb * mix(1.0, open, uContact);
      float lit = mix(o.g, o.b, uGroundContact);
      float shade = uGround * (1.0 - lit);
      gl_FragColor = vec4(color, d.a + (1.0 - d.a) * shade);
    }`,
  blending: CustomBlending,
  blendEquation: AddEquation,
  blendSrc: OneFactor,
  blendDst: OneFactor,
  blendSrcAlpha: OneFactor,
  blendDstAlpha: OneFactor,
  depthTest: false,
  depthWrite: false
})

const brightPass = new ShaderMaterial({
  uniforms: { tSum: { value: null as Texture | null }, uInv: { value: 1 }, uExposure: { value: 1 } },
  vertexShader: VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tSum;
    uniform float uInv, uExposure;
    varying vec2 vUv;
    void main() {
      vec3 c = texture2D(tSum, vUv).rgb * uInv * uExposure;
      float peak = max(c.r, max(c.g, c.b));
      // Only light brighter than white spills over.
      float k = smoothstep(1.6, 3.2, peak);
      gl_FragColor = vec4(min(c, vec3(24.0)) * k, 1.0);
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
      vec3 c = texture2D(tSrc, vUv).rgb * 0.227027;
      c += (texture2D(tSrc, vUv + uStep * 1.3846).rgb + texture2D(tSrc, vUv - uStep * 1.3846).rgb) * 0.316216;
      c += (texture2D(tSrc, vUv + uStep * 3.2308).rgb + texture2D(tSrc, vUv - uStep * 3.2308).rgb) * 0.070270;
      gl_FragColor = vec4(c, 1.0);
    }`,
  blending: NoBlending,
  depthTest: false,
  depthWrite: false
})

/**
 * three.js's own tone curves (AgX among them), so both renders use the same
 * math. Exposure is applied before the curve here, so the chunk's uniform goes.
 */
const CUSTOM_FROM = 'vec3 CustomToneMapping( vec3 color ) { return color; }'
if (!ShaderChunk.tonemapping_pars_fragment.includes(CUSTOM_FROM)) throw new Error('three.js has a new tone mapping chunk: look at hq.ts.')
// three.js leaves one curve open. Here it is AgX with a gentle S over it, bent on the screen's scale round a dark middle grey.
ShaderChunk.tonemapping_pars_fragment = ShaderChunk.tonemapping_pars_fragment.replace(CUSTOM_FROM, `vec3 CustomToneMapping( vec3 color ) {

	vec3 c = pow( clamp( AgXToneMapping( color ), 0.0, 1.0 ), vec3( 1.0 / 2.2 ) );
	const float mid = 0.42, bend = 1.28;
	vec3 low = mid * pow( c / mid, vec3( bend ) ), high = 1.0 - ( 1.0 - mid ) * pow( ( 1.0 - c ) / ( 1.0 - mid ), vec3( bend ) );
	return pow( mix( low, high, step( mid, c ) ), vec3( 2.2 ) );

}`)

const THREE_TONE_CURVES = ShaderChunk.tonemapping_pars_fragment
  .replace(/uniform\s+float\s+toneMappingExposure\s*;/, '')
  .replace(/toneMappingExposure/g, '1.0')

const resolve = new ShaderMaterial({
  uniforms: {
    tSum: { value: null as Texture | null },
    tB0: { value: null as Texture | null },
    tB1: { value: null as Texture | null },
    tB2: { value: null as Texture | null },
    tB3: { value: null as Texture | null },
    tB4: { value: null as Texture | null },
    uInv: { value: 1 },
    uExposure: { value: 1 },
    uBloom: { value: 0 },
    uSpread: { value: 0.5 },
    uView: { value: 0 },
    uLightAlpha: { value: 0 },
    tGlass: { value: null as Texture | null }
  },
  vertexShader: VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tSum, tGlass, tB0, tB1, tB2, tB3, tB4;
    uniform float uInv, uExposure, uBloom, uSpread, uLightAlpha;
    uniform int uView;
    varying vec2 vUv;

    ${THREE_TONE_CURVES}

    // Khronos PBR Neutral, the same curve the standard render uses.
    vec3 neutral(vec3 color) {
      const float start = 0.8 - 0.04;
      const float desaturation = 0.15;
      float x = min(color.r, min(color.g, color.b));
      float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
      color -= offset;
      float peak = max(color.r, max(color.g, color.b));
      if (peak < start) return color;
      float d = 1.0 - start;
      float newPeak = 1.0 - d * d / (peak + d - start);
      color *= newPeak / peak;
      float g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
      return mix(color, vec3(newPeak), g);
    }

    vec3 toSrgb(vec3 c) {
      c = clamp(c, 0.0, 1.0);
      return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
    }

    void main() {
      vec4 acc = texture2D(tSum, vUv) * uInv;
      vec3 lin = max(acc.rgb, 0.0) * uExposure;
      float alpha = clamp(acc.a, 0.0, 1.0);
      if (uLightAlpha > 0.5) {
        // Light seen where little is opaque (a reflection on glass) keeps enough coverage to be seen.
        float peak = max(lin.r, max(lin.g, lin.b));
        alpha = max(alpha, clamp(peak, 0.0, 1.0) * texture2D(tGlass, vUv).r);
      }
      if (uBloom > 0.0) {
        // Wider levels count for more as the halo is spread.
        vec3 halo = texture2D(tB0, vUv).rgb * mix(1.0, 0.5, uSpread)
          + texture2D(tB1, vUv).rgb * mix(0.7, 0.8, uSpread)
          + texture2D(tB2, vUv).rgb * mix(0.4, 1.0, uSpread)
          + texture2D(tB3, vUv).rgb * mix(0.15, 1.1, uSpread)
          + texture2D(tB4, vUv).rgb * mix(0.05, 1.2, uSpread);
        halo *= uBloom * 0.28;
        lin += halo;
        // Light that spills past the edge needs something to be seen on.
        alpha = clamp(alpha + max(halo.r, max(halo.g, halo.b)), 0.0, 1.0);
      }
      vec3 color = alpha > 0.0001 ? lin / alpha : vec3(0.0);
      color = uView == 1 ? AgXToneMapping(color) : uView == 3 ? CustomToneMapping(color) : uView == 2 ? color : neutral(color);
      color = toSrgb(color);
      gl_FragColor = vec4(color * alpha, alpha);
    }`,
  // The shader does its own curve; without this three.js would also add its tone
  // mapping functions whenever the renderer's tone mapping is on, and they clash.
  toneMapped: false,
  blending: NoBlending,
  depthTest: false,
  depthWrite: false
})

const quad = new FullScreenQuad(combine)
// From both sides: grass and leaves have no back of their own.
const white = new MeshLambertMaterial({ color: 0xffffff, side: DoubleSide })

/** The canvas faces the viewer. */
const CANVAS_NORMAL = new Vector3(0, 0, 1)
/** Half-angle of the cone the canvas's contact shading looks over (radians). */
const CONTACT_CONE = (32 * Math.PI) / 180

function halton(i: number, base: number): number {
  let f = 1, r = 0
  let n = i
  while (n > 0) {
    f /= base
    r += f * (n % base)
    n = Math.floor(n / base)
  }
  return r
}

/** A unit vector at right angles to `v`. */
function tangentOf(v: Vector3): Vector3 {
  const a = Math.abs(v.y) < 0.95 ? new Vector3(0, 1, 0) : new Vector3(1, 0, 0)
  return a.cross(v).normalize()
}

/** `dir` moved to a point on a disc of angular radius `spread` (radians) around it. */
function wander(dir: Vector3, spread: number, i: number, a: number, b: number): Vector3 {
  if (spread <= 0) return dir.clone()
  const u = halton(i + 1, a), v = halton(i + 1, b)
  const r = Math.sqrt(u) * Math.tan(spread), phi = v * Math.PI * 2
  const t1 = tangentOf(dir), t2 = dir.clone().cross(t1)
  return dir.clone().addScaledVector(t1, r * Math.cos(phi)).addScaledVector(t2, r * Math.sin(phi)).normalize()
}

function aim(light: DirectionalLight, centre: Vector3, dir: Vector3, radius: number): void {
  light.position.copy(centre).addScaledVector(dir, radius * 3)
  light.target.position.copy(centre)
  light.target.updateMatrixWorld(true)
  light.updateMatrixWorld(true)
  const cam = light.shadow.camera
  cam.left = -radius
  cam.right = radius
  cam.top = radius
  cam.bottom = -radius
  cam.near = radius * 0.5
  cam.far = radius * 9
  cam.updateProjectionMatrix()
}

/** What one pass is drawn in: three pictures of the light (then they are summed). */
const PIECES = ['direct', 'ambient', 'open'] as const
type Piece = (typeof PIECES)[number]

type Saved = ReturnType<HqRender['save']>

/**
 * One high-quality picture in the making. Everything it changes in the scene
 * is put back at the end of every slice, so the app can go on drawing the same
 * scene in between.
 */
export class HqRender {
  /** The pass in progress, which of its pieces (3: the sum), and which strip of that. */
  private pass = 0
  private piece = 0
  private part = 0
  /** Strips the piece in progress is drawn in. Few scenes need any, but it is only known once the first ones are drawn. */
  private parts = 1
  private readonly sizers = { direct: new PartSizer(4), ambient: new PartSizer(4), open: new PartSizer(4) }
  private sumMs = 0.2
  /** three.js's count of renders when the last slice ended: if it has moved on, the shadow maps are someone else's. */
  private frame = -1
  private resets = resetCount()

  private constructor(
    private r: WebGLRenderer, private rig: HqRig, private s: RenderSettings, private passes: number, private t: Targets,
    private outW: number, private outH: number, private centre: Vector3, private radius: number, private ready: () => void
  ) {}

  /**
   * Null when it can't run or there is nothing to draw. `ready` is called
   * before every slice: it sets up what the scene's shaders read beyond the
   * scene itself, which other layers' drawing may have changed.
   */
  static start(r: WebGLRenderer, rig: HqRig, outW: number, outH: number, s: RenderSettings, samples: number, ready: () => void = () => {}): HqRender | null {
    if (!hqSupported(r)) return null
    const box = new Box3().setFromObject(rig.root)
    if (box.isEmpty()) return null
    const scale = Math.min(1, HQ_MAX_SIZE / Math.max(outW, outH))
    const w = Math.max(1, Math.round(outW * scale)), h = Math.max(1, Math.round(outH * scale))
    const sphere = box.getBoundingSphere(new Sphere())
    return new HqRender(r, rig, s, Math.max(1, Math.round(samples)), takeTargets(w, h), outW, outH, sphere.center, Math.max(8, sphere.radius * 1.05), ready)
  }

  get done(): boolean {
    return this.pass >= this.passes
  }

  /** How far it is, 0 to 1. */
  get progress(): number {
    return this.pass / this.passes
  }

  /** Starts compiling the shaders its passes draw the scene with, without drawing or waiting. */
  warm(): void {
    this.ready()
    const saved = this.save()
    try {
      this.enter()
      this.r.setRenderTarget(this.t.direct)
      this.r.compile(this.rig.scene, this.rig.camera)
    } finally {
      this.restore(saved)
    }
  }

  /** Draws all of it now. The page waits, but the desktop still gets its turns. */
  finish(): void {
    const gate = gpuGate(this.r)
    while (!this.done) gate.sliceSync((room) => this.fill(room))
  }

  /** Draws it while the window goes on answering. False when `going` said to stop. */
  async run(going: () => boolean = () => true): Promise<boolean> {
    while (!this.done) {
      await gpuGate(this.r).slice((room) => going() && this.fill(room))
      // Back again already, but the sum so far is gone.
      if (this.resets !== resetCount()) throw new ContextLostError()
      if (!going()) return false
    }
    return true
  }

  /** The finished picture, into the renderer's own canvas, which must have the size asked for. */
  resolve(): void {
    const { t, rig, s } = this
    resolveLinear(this.r, t.sum.texture, 1 / this.passes, t.w, t.h, this.outW, this.outH, { exposure: rig.exposure, view: rig.view, bloom: s.bloom, bloomRadius: s.bloomRadius }, null)
  }

  /** Gives its buffers back. */
  dispose(): void {
    giveBack(this.t)
  }

  /** Draws as much as the slice has room for. */
  private fill(room: SliceRoom): void {
    const { r } = this
    this.ready()
    let mapsMoved = r.info.render.frame !== this.frame
    const saved = this.save()
    try {
      this.enter()
      if (!this.pass && !this.piece && !this.part) {
        r.setRenderTarget(this.t.sum)
        r.clear()
      }
      let posed = -1
      while (!this.done) {
        const name = PIECES[this.piece] as Piece | undefined
        const guess = name ? this.sizers[name].guess : this.sumMs
        if (!room.empty && (!guess || guess > room.left)) break
        if (!name) {
          room.draw('hq sum', guess, () => this.add(), (ms) => (this.sumMs = ms))
          this.piece = 0
          this.pass++
          continue
        }
        if (posed !== this.pass) {
          this.pose(this.pass, saved)
          posed = this.pass
        }
        if (mapsMoved || (!this.piece && !this.part)) r.shadowMap.needsUpdate = true
        mapsMoved = false
        const sizer = this.sizers[name]
        if (!this.part) this.parts = sizer.parts
        const { part, parts } = this
        room.draw(`hq ${name}`, guess || room.left, () => this.draw(name, part, parts, saved), (ms) => parts === sizer.parts && sizer.learn(ms, limits().gpuSliceMs))
        if (++this.part < parts) continue
        this.part = 0
        this.piece++
      }
    } finally {
      this.restore(saved)
      this.frame = r.info.render.frame
    }
  }

  /** Everything the render changes, to put back afterwards. */
  private save() {
    const { r, rig } = this
    const { scene, hemi, key, fill, rim, dome, contact, ground, plane } = rig
    const materials: [MeshStandardMaterial, number][] = []
    rig.root.traverse((child) => {
      // One per texture tile on an object whose texture is cut into several.
      const all = (child as Mesh).material as MeshStandardMaterial | MeshStandardMaterial[] | undefined
      for (const m of Array.isArray(all) ? all : all ? [all] : []) if (m.emissiveIntensity !== undefined) materials.push([m, m.emissiveIntensity])
    })
    return {
      hemi: hemi.intensity, key: key.intensity, fill: fill.intensity, rim: rim.intensity, dome: dome.intensity, ground: ground.intensity,
      domeColor: dome.color.clone(), groundColor: ground.color.clone(),
      contact: contact.intensity, contactColor: contact.color.clone(), contactCast: contact.castShadow,
      contactPos: contact.position.clone(), contactTarget: contact.target.position.clone(),
      keyPos: key.position.clone(), groundPos: ground.position.clone(), domePos: dome.position.clone(),
      keyTarget: key.target.position.clone(), groundTarget: ground.target.position.clone(), domeTarget: dome.target.position.clone(),
      keyCast: key.castShadow, domeCast: dome.castShadow, groundCast: ground.castShadow,
      keyShadow: key.shadow.intensity,
      env: scene.environmentIntensity, plane: plane.visible,
      autoClear: r.autoClear, shadowAuto: r.shadowMap.autoUpdate,
      clearColor: r.getClearColor(new Color()), clearAlpha: r.getClearAlpha(), target: r.getRenderTarget(),
      keyDir: key.position.clone().sub(key.target.position).normalize(),
      groundDir: ground.position.clone().sub(ground.target.position).normalize(),
      lamps: rig.lamps.map((l) => ({
        ...l,
        intensity: l.light.intensity,
        pos: l.light.position.clone(),
        target: 'target' in l.light ? (l.light.target as { position: Vector3 }).position.clone() : null
      })),
      materials,
      useGround: rig.groundShadow && plane.visible
    }
  }

  private enter(): void {
    const { r, rig, s, t } = this
    const useGround = rig.groundShadow && rig.plane.visible
    rig.key.castShadow = true
    rig.dome.castShadow = true
    rig.contact.castShadow = useGround
    rig.ground.castShadow = useGround
    rig.key.shadow.intensity = Math.max(0, Math.min(1, s.shadow))
    r.autoClear = false
    r.shadowMap.autoUpdate = false
    r.shadowMap.needsUpdate = false
    r.setClearColor(0x000000, 0)
    combine.uniforms.tDirect.value = t.direct.texture
    combine.uniforms.tAmbient.value = t.ambient.texture
    combine.uniforms.tOpen.value = t.open.texture
    combine.uniforms.uContact.value = Math.max(0, Math.min(1, s.contact))
    combine.uniforms.uGround.value = useGround ? rig.groundOpacity * 2.2 : 0
  }

  /** The direction the canvas's contact shading looks from in pass `i`. */
  private contactDir(i: number): Vector3 {
    // Many nearby directions, so their shadows blend into one.
    return wander(CANVAS_NORMAL, CONTACT_CONE, i, 29, 31)
  }

  /** The camera and the lights where they stand in pass `i`. */
  private pose(i: number, saved: Saved): void {
    const { rig, t, centre, radius, passes } = this
    const soft = (Math.max(0, Math.min(30, this.s.softness)) * Math.PI) / 180
    // A different spot inside the pixel each pass: this is the anti-aliasing.
    rig.camera.setViewOffset(t.w, t.h, halton(i + 1, 2) - 0.5, halton(i + 1, 3) - 0.5, t.w, t.h)
    aim(rig.key, centre, wander(saved.keyDir, soft, i, 5, 7), radius)
    if (saved.useGround) aim(rig.ground, centre, wander(saved.groundDir, soft * 1.6, i, 11, 13), radius)
    // Evenly spread directions (a Fibonacci sphere), one per pass.
    const z = 1 - (2 * i + 1) / passes, ring = Math.sqrt(Math.max(0, 1 - z * z)), phi = i * 2.399963229728653 + 0.7
    aim(rig.dome, centre, new Vector3(ring * Math.cos(phi), ring * Math.sin(phi), z), radius)
    if (saved.useGround) aim(rig.contact, centre, this.contactDir(i), radius)
    saved.lamps.forEach((l, k) => {
      if (l.panel) {
        // A point on the panel: its shadows blend into the panel's soft edge.
        const u = halton(i + 1, 29 + k * 2) * 2 - 1, v = halton(i + 1, 31 + k * 2) * 2 - 1
        l.light.position.copy(l.pos).addScaledVector(l.panel.u, u).addScaledVector(l.panel.v, v)
        l.light.updateMatrixWorld(true)
        return
      }
      if (l.radius <= 0) return
      if (l.kind === 'sun' && l.target) {
        const dir = wander(l.pos.clone().sub(l.target).normalize(), l.radius, i, 17 + k * 2, 19 + k * 2)
        l.light.position.copy(l.target).addScaledVector(dir, l.pos.distanceTo(l.target))
      } else if (l.kind === 'point' || l.kind === 'spot') {
        // A point inside a ball of the light's size.
        const u = halton(i + 1, 17 + k * 2), v = halton(i + 1, 19 + k * 2), w = halton(i + 1, 23)
        const zz = 1 - 2 * u, rr = Math.sqrt(Math.max(0, 1 - zz * zz)), ph = v * Math.PI * 2, rad = l.radius * Math.cbrt(w)
        l.light.position.set(l.pos.x + rad * rr * Math.cos(ph), l.pos.y + rad * rr * Math.sin(ph), l.pos.z + rad * zz)
      }
      l.light.updateMatrixWorld(true)
    })
  }

  /** One strip of one piece: the lights that count in it are switched on, all others off. */
  private draw(piece: Piece, part: number, parts: number, saved: Saved): void {
    const { r, rig, t } = this
    const { scene, hemi, key, fill, rim, dome, contact, ground, plane } = rig
    const direct = piece === 'direct', ambient = piece === 'ambient', open = piece === 'open'
    hemi.intensity = ambient ? saved.hemi : 0
    scene.environmentIntensity = ambient ? saved.env : 0
    key.intensity = direct ? saved.key : 0
    fill.intensity = direct ? saved.fill : 0
    rim.intensity = direct ? saved.rim : 0
    for (const l of saved.lamps) l.light.intensity = direct ? l.intensity : 0
    for (const [m, glow] of saved.materials) m.emissiveIntensity = direct ? glow : 0
    dome.intensity = 0
    ground.intensity = 0
    contact.intensity = 0
    plane.visible = false
    if (open) {
      // How open each point is (red), and where the canvas is in shadow (green).
      dome.color.setRGB(Math.PI, 0, 0)
      dome.intensity = 1
      if (saved.useGround) {
        const facing = Math.max(0.05, ground.position.clone().sub(ground.target.position).normalize().z)
        ground.color.setRGB(0, Math.PI / facing, 0)
        ground.intensity = 1
        contact.color.setRGB(0, 0, Math.PI / Math.max(0.05, this.contactDir(this.pass).z))
        contact.intensity = 1
      }
      plane.visible = saved.useGround
    }
    const into = t[piece]
    const y = Math.floor((t.h * part) / parts)
    into.scissorTest = parts > 1
    into.scissor.set(0, y, t.w, Math.floor((t.h * (part + 1)) / parts) - y)
    scene.overrideMaterial = open ? white : null
    r.setRenderTarget(into)
    r.clear()
    r.render(scene, rig.camera)
    scene.overrideMaterial = null
    into.scissorTest = false
    dome.color.copy(saved.domeColor)
    ground.color.copy(saved.groundColor)
  }

  /** The finished pass into the running sum. */
  private add(): void {
    quad.material = combine
    this.r.setRenderTarget(this.t.sum)
    quad.render(this.r)
  }

  private restore(saved: Saved): void {
    const { r, rig } = this
    const { scene, camera, hemi, key, fill, rim, dome, contact, ground, plane } = rig
    scene.overrideMaterial = null
    camera.clearViewOffset()
    hemi.intensity = saved.hemi
    key.intensity = saved.key
    fill.intensity = saved.fill
    rim.intensity = saved.rim
    for (const l of saved.lamps) {
      l.light.intensity = l.intensity
      l.light.position.copy(l.pos)
      l.light.updateMatrixWorld(true)
    }
    dome.intensity = saved.dome
    ground.intensity = saved.ground
    dome.color.copy(saved.domeColor)
    ground.color.copy(saved.groundColor)
    key.position.copy(saved.keyPos)
    ground.position.copy(saved.groundPos)
    dome.position.copy(saved.domePos)
    key.target.position.copy(saved.keyTarget)
    ground.target.position.copy(saved.groundTarget)
    dome.target.position.copy(saved.domeTarget)
    key.castShadow = saved.keyCast
    dome.castShadow = saved.domeCast
    contact.castShadow = saved.contactCast
    contact.intensity = saved.contact
    contact.color.copy(saved.contactColor)
    contact.position.copy(saved.contactPos)
    contact.target.position.copy(saved.contactTarget)
    ground.castShadow = saved.groundCast
    key.shadow.intensity = saved.keyShadow
    scene.environmentIntensity = saved.env
    plane.visible = saved.plane
    for (const [m, glow] of saved.materials) m.emissiveIntensity = glow
    r.shadowMap.autoUpdate = saved.shadowAuto
    r.shadowMap.needsUpdate = true
    r.setRenderTarget(saved.target)
    r.autoClear = saved.autoClear
    r.setClearColor(saved.clearColor, saved.clearAlpha)
  }
}

/**
 * Renders the scene into the renderer's own canvas, which must already be
 * `outW` x `outH`, before it returns. Returns false when it can't run, and
 * nothing was drawn.
 */
export function renderHq(r: WebGLRenderer, rig: HqRig, outW: number, outH: number, s: RenderSettings, samples: number): boolean {
  const job = HqRender.start(r, rig, outW, outH, s, samples)
  if (!job) return false
  try {
    job.finish()
    job.resolve()
  } finally {
    job.dispose()
  }
  return true
}

/** Starts compiling what resolveLinear draws with onto the canvas. */
export function warmResolve(r: WebGLRenderer, bloom: boolean): void {
  warmPasses(r, [resolve], null)
  if (!bloom) return
  const like = target(2, 2, false)
  warmPasses(r, [brightPass, blurPass], like)
  like.dispose()
}

let one: DataTexture | null = null

/** A single white pixel. */
function everywhere(): DataTexture {
  if (!one) {
    one = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
    one.needsUpdate = true
  }
  return one
}

/** How linear light becomes the finished picture. */
export interface ResolveOptions {
  exposure: number
  view: ViewTransform
  bloom: number
  bloomRadius: number
  /**
   * Light where nothing is opaque counts toward coverage, so reflections on
   * glass show over the canvas instead of vanishing with the transparent
   * background behind them. A texture says where that glass is (red); true is everywhere.
   */
  lightAlpha?: boolean | Texture
}

/**
 * Turns linear, premultiplied light (`src` x `inv`, `w` x `h`) into the
 * finished picture: bloom, the view transform and sRGB, `outW` x `outH`, into
 * `out` (null: the renderer's own canvas). Changes the renderer's target and viewport.
 */
export function resolveLinear(
  r: WebGLRenderer, src: Texture, inv: number, w: number, h: number, outW: number, outH: number, o: ResolveOptions, out: WebGLRenderTarget | null
): void {
  const autoClear = r.autoClear
  const clearColor = r.getClearColor(new Color()), clearAlpha = r.getClearAlpha()
  r.autoClear = false
  const bloom = Math.max(0, o.bloom)
  const b = ensureBloom(w, h)
  if (bloom > 0) {
    // Bloom: keep what is brighter than white, blur it at several sizes.
    brightPass.uniforms.tSum.value = src
    brightPass.uniforms.uInv.value = inv
    brightPass.uniforms.uExposure.value = o.exposure
    quad.material = brightPass
    r.setRenderTarget(b.bright)
    quad.render(r)
    let from: WebGLRenderTarget = b.bright
    quad.material = blurPass
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      const a = b.blurA[i], c = b.blurB[i]
      blurPass.uniforms.tSrc.value = from.texture
      blurPass.uniforms.uStep.value.set(1 / a.width, 0)
      r.setRenderTarget(a)
      quad.render(r)
      blurPass.uniforms.tSrc.value = a.texture
      blurPass.uniforms.uStep.value.set(0, 1 / a.height)
      r.setRenderTarget(c)
      quad.render(r)
      from = c
    }
  }
  resolve.uniforms.tSum.value = src
  resolve.uniforms.uInv.value = inv
  resolve.uniforms.uExposure.value = o.exposure
  resolve.uniforms.uBloom.value = bloom
  resolve.uniforms.uSpread.value = Math.max(0, Math.min(1, o.bloomRadius))
  resolve.uniforms.uView.value = o.view === 'agx' ? 1 : o.view === 'standard' ? 2 : o.view === 'agx-contrast' ? 3 : 0
  resolve.uniforms.uLightAlpha.value = o.lightAlpha ? 1 : 0
  resolve.uniforms.tGlass.value = o.lightAlpha && o.lightAlpha !== true ? o.lightAlpha : everywhere()
  resolve.uniforms.tB0.value = b.blurB[0].texture
  resolve.uniforms.tB1.value = b.blurB[1].texture
  resolve.uniforms.tB2.value = b.blurB[2].texture
  resolve.uniforms.tB3.value = b.blurB[3].texture
  resolve.uniforms.tB4.value = b.blurB[4].texture
  quad.material = resolve
  r.setRenderTarget(out)
  r.setViewport(0, 0, outW, outH)
  r.setClearColor(0x000000, 0)
  r.clear()
  quad.render(r)
  r.autoClear = autoClear
  r.setClearColor(clearColor, clearAlpha)
}
