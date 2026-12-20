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

import {
  AddEquation, Box3, Color, CustomBlending, HalfFloatType, LinearFilter, MeshLambertMaterial, NoBlending, OneFactor,
  RGBAFormat, ShaderChunk, ShaderMaterial, Sphere, Vector2, Vector3, WebGLRenderTarget,
  type DirectionalLight, type Group, type HemisphereLight, type Light, type Mesh, type MeshStandardMaterial,
  type PerspectiveCamera, type Scene, type Texture, type WebGLRenderer
} from 'three'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import type { LightKind, RenderSettings, ViewTransform } from './types'

/** A light object. Point and spot lights move within `radius` (world px) each pass, a sun turns within `radius` (radians). */
export interface HqLamp {
  light: Light
  kind: LightKind
  radius: number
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
  bright: WebGLRenderTarget
  blurA: WebGLRenderTarget[]
  blurB: WebGLRenderTarget[]
}

let targets: Targets | null = null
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
  if (!targets) return
  for (const t of [targets.direct, targets.ambient, targets.open, targets.sum, targets.bright, ...targets.blurA, ...targets.blurB]) t.dispose()
  targets = null
}

function ensureTargets(w: number, h: number): Targets {
  if (targets && targets.w === w && targets.h === h) return targets
  disposeTargets()
  const blurA: WebGLRenderTarget[] = [], blurB: WebGLRenderTarget[] = []
  for (let i = 0; i < BLOOM_LEVELS; i++) {
    const bw = Math.max(2, w >> (i + 1)), bh = Math.max(2, h >> (i + 1))
    blurA.push(target(bw, bh, false))
    blurB.push(target(bw, bh, false))
  }
  targets = {
    w, h,
    direct: target(w, h, true),
    ambient: target(w, h, true),
    open: target(w, h, true),
    sum: target(w, h, false),
    bright: target(Math.max(2, w >> 1), Math.max(2, h >> 1), false),
    blurA, blurB
  }
  return targets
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
      float lit = mix(o.g, open, uGroundContact);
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
    uView: { value: 0 }
  },
  vertexShader: VERT,
  fragmentShader: /* glsl */ `
    uniform sampler2D tSum, tB0, tB1, tB2, tB3, tB4;
    uniform float uInv, uExposure, uBloom, uSpread;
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
      color = uView == 1 ? AgXToneMapping(color) : uView == 2 ? color : neutral(color);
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
const white = new MeshLambertMaterial({ color: 0xffffff })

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

/**
 * Renders the scene into the renderer's own canvas, which must already be
 * `outW` x `outH`. Returns false when it can't run, and nothing was drawn.
 */
export function renderHq(r: WebGLRenderer, rig: HqRig, outW: number, outH: number, s: RenderSettings, samples: number): boolean {
  if (!hqSupported(r)) return false
  const { scene, camera, root, hemi, key, fill, rim, dome, ground, plane } = rig
  const box = new Box3().setFromObject(root)
  if (box.isEmpty()) return false

  const scale = Math.min(1, HQ_MAX_SIZE / Math.max(outW, outH))
  const w = Math.max(1, Math.round(outW * scale)), h = Math.max(1, Math.round(outH * scale))
  const t = ensureTargets(w, h)
  const N = Math.max(1, Math.round(samples))
  const sphere = box.getBoundingSphere(new Sphere())
  const centre = sphere.center, radius = Math.max(8, sphere.radius * 1.05)

  // Everything this render changes, to put back afterwards.
  const saved = {
    hemi: hemi.intensity, key: key.intensity, fill: fill.intensity, rim: rim.intensity, dome: dome.intensity, ground: ground.intensity,
    domeColor: dome.color.clone(), groundColor: ground.color.clone(),
    keyPos: key.position.clone(), groundPos: ground.position.clone(), domePos: dome.position.clone(),
    keyTarget: key.target.position.clone(), groundTarget: ground.target.position.clone(), domeTarget: dome.target.position.clone(),
    keyCast: key.castShadow, domeCast: dome.castShadow, groundCast: ground.castShadow,
    keyShadow: key.shadow.intensity,
    env: scene.environmentIntensity, plane: plane.visible,
    autoClear: r.autoClear, shadowAuto: r.shadowMap.autoUpdate,
    clearColor: r.getClearColor(new Color()), clearAlpha: r.getClearAlpha()
  }
  const keyDir = key.position.clone().sub(key.target.position).normalize()
  const groundDir = ground.position.clone().sub(ground.target.position).normalize()
  const lamps = rig.lamps.map((l) => ({
    ...l,
    intensity: l.light.intensity,
    pos: l.light.position.clone(),
    target: 'target' in l.light ? (l.light.target as { position: Vector3 }).position.clone() : null
  }))
  const materials: [MeshStandardMaterial, number][] = []
  root.traverse((child) => {
    const m = (child as Mesh).material as MeshStandardMaterial | undefined
    if (m && m.emissiveIntensity !== undefined) materials.push([m, m.emissiveIntensity])
  })
  const soft = (Math.max(0, Math.min(30, s.softness)) * Math.PI) / 180
  const useGround = rig.groundShadow && plane.visible

  try {
    key.castShadow = true
    dome.castShadow = true
    ground.castShadow = useGround
    key.shadow.intensity = Math.max(0, Math.min(1, s.shadow))
    r.autoClear = false
    r.shadowMap.autoUpdate = false
    r.setClearColor(0x000000, 0)
    r.setRenderTarget(t.sum)
    r.clear()

    combine.uniforms.tDirect.value = t.direct.texture
    combine.uniforms.tAmbient.value = t.ambient.texture
    combine.uniforms.tOpen.value = t.open.texture
    combine.uniforms.uContact.value = Math.max(0, Math.min(1, s.contact))
    combine.uniforms.uGround.value = useGround ? rig.groundOpacity * 2.2 : 0

    for (let i = 0; i < N; i++) {
      // A different spot inside the pixel each pass: this is the anti-aliasing.
      camera.setViewOffset(w, h, halton(i + 1, 2) - 0.5, halton(i + 1, 3) - 0.5, w, h)
      aim(key, centre, wander(keyDir, soft, i, 5, 7), radius)
      if (useGround) aim(ground, centre, wander(groundDir, soft * 1.6, i, 11, 13), radius)
      // Evenly spread directions (a Fibonacci sphere), one per pass.
      const z = 1 - (2 * i + 1) / N, ring = Math.sqrt(Math.max(0, 1 - z * z)), phi = i * 2.399963229728653 + 0.7
      const domeDir = new Vector3(ring * Math.cos(phi), ring * Math.sin(phi), z)
      aim(dome, centre, domeDir, radius)
      lamps.forEach((l, k) => {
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
      r.shadowMap.needsUpdate = true

      // Direct light.
      hemi.intensity = 0
      scene.environmentIntensity = 0
      key.intensity = saved.key
      fill.intensity = saved.fill
      rim.intensity = saved.rim
      for (const l of lamps) l.light.intensity = l.intensity
      dome.intensity = 0
      ground.intensity = 0
      plane.visible = false
      for (const [m, glow] of materials) m.emissiveIntensity = glow
      r.setRenderTarget(t.direct)
      r.clear()
      r.render(scene, camera)

      // Sky and reflections.
      hemi.intensity = saved.hemi
      scene.environmentIntensity = saved.env
      key.intensity = 0
      fill.intensity = 0
      rim.intensity = 0
      for (const l of lamps) l.light.intensity = 0
      for (const [m] of materials) m.emissiveIntensity = 0
      r.setRenderTarget(t.ambient)
      r.clear()
      r.render(scene, camera)

      // How open each point is (red), and where the canvas is in shadow (green).
      hemi.intensity = 0
      scene.environmentIntensity = 0
      dome.color.setRGB(Math.PI, 0, 0)
      dome.intensity = 1
      if (useGround) {
        const facing = Math.max(0.05, ground.position.clone().sub(ground.target.position).normalize().z)
        ground.color.setRGB(0, Math.PI / facing, 0)
        ground.intensity = 1
      }
      plane.visible = useGround
      scene.overrideMaterial = white
      r.setRenderTarget(t.open)
      r.clear()
      r.render(scene, camera)
      scene.overrideMaterial = null
      dome.color.copy(saved.domeColor)
      ground.color.copy(saved.groundColor)

      quad.material = combine
      r.setRenderTarget(t.sum)
      quad.render(r)
    }
  } finally {
    scene.overrideMaterial = null
    camera.clearViewOffset()
    hemi.intensity = saved.hemi
    key.intensity = saved.key
    fill.intensity = saved.fill
    rim.intensity = saved.rim
    for (const l of lamps) {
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
    ground.castShadow = saved.groundCast
    key.shadow.intensity = saved.keyShadow
    scene.environmentIntensity = saved.env
    plane.visible = saved.plane
    for (const [m, glow] of materials) m.emissiveIntensity = glow
    r.shadowMap.autoUpdate = saved.shadowAuto
    r.shadowMap.needsUpdate = true
  }

  // Bloom: keep what is brighter than white, blur it at several sizes.
  const bloom = Math.max(0, s.bloom)
  if (bloom > 0) {
    brightPass.uniforms.tSum.value = t.sum.texture
    brightPass.uniforms.uInv.value = 1 / N
    brightPass.uniforms.uExposure.value = rig.exposure
    quad.material = brightPass
    r.setRenderTarget(t.bright)
    quad.render(r)
    let src: WebGLRenderTarget = t.bright
    quad.material = blurPass
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      const a = t.blurA[i], b = t.blurB[i]
      blurPass.uniforms.tSrc.value = src.texture
      blurPass.uniforms.uStep.value.set(1 / a.width, 0)
      r.setRenderTarget(a)
      quad.render(r)
      blurPass.uniforms.tSrc.value = a.texture
      blurPass.uniforms.uStep.value.set(0, 1 / a.height)
      r.setRenderTarget(b)
      quad.render(r)
      src = b
    }
  }

  resolve.uniforms.tSum.value = t.sum.texture
  resolve.uniforms.uInv.value = 1 / N
  resolve.uniforms.uExposure.value = rig.exposure
  resolve.uniforms.uBloom.value = bloom
  resolve.uniforms.uSpread.value = Math.max(0, Math.min(1, s.bloomRadius))
  resolve.uniforms.uView.value = rig.view === 'agx' ? 1 : rig.view === 'standard' ? 2 : 0
  resolve.uniforms.tB0.value = t.blurB[0].texture
  resolve.uniforms.tB1.value = t.blurB[1].texture
  resolve.uniforms.tB2.value = t.blurB[2].texture
  resolve.uniforms.tB3.value = t.blurB[3].texture
  resolve.uniforms.tB4.value = t.blurB[4].texture
  quad.material = resolve
  r.setRenderTarget(null)
  r.setViewport(0, 0, outW, outH)
  r.setClearColor(0x000000, 0)
  r.clear()
  quad.render(r)
  r.autoClear = saved.autoClear
  r.setClearColor(saved.clearColor, saved.clearAlpha)
  return true
}
