// Smoke and fire on a GPU grid: a stable-fluids solver (semi-Lagrangian
// advection, buoyancy, vorticity confinement, noise, a Jacobi pressure
// projection) run in WebGL2 fragment shaders.
//
// The 3D grid lives in a 2D float texture as tiles, one tile per z slice
// (the atlas), so every pass is one full-screen draw. For drawing, the
// current frame is copied into a real 3D texture with each cell's light
// (how much smoke lies between it and the key light) in its alpha.
//
// Everything runs from the same empty start, so a frame is the same picture
// however the timeline got there: checkpoints (exact float copies) make
// scrubbing back cheap.

import {
  ClampToEdgeWrapping,
  Color,
  Data3DTexture,
  DataTexture,
  FloatType,
  GLSL3,
  HalfFloatType,
  LinearFilter,
  NearestFilter,
  RGBAFormat,
  RedFormat,
  ShaderMaterial,
  UnsignedByteType,
  Vector3,
  WebGL3DRenderTarget,
  WebGLRenderTarget,
  type WebGLRenderer
} from 'three'
import { Pacer } from './slices'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'

/** The solver's numbers, in grid terms: cells, seconds. */
export interface SimParams {
  n: [number, number, number]
  fps: number
  substeps: number
  iterations: number
  /** Frames during which the emitter gives off. */
  emitFrom: number
  emitTo: number
  density: number
  heat: number
  fuel: number
  /** cells/s² per unit of heat, and per unit of smoke (downward). */
  buoyancy: number
  weight: number
  vorticity: number
  /** cells/s², and noise cells per cell (1 / size in cells). */
  turbulence: number
  frequency: number
  /** cells/s, and 1/s. */
  wind: [number, number, number]
  drag: number
  push: [number, number, number]
  fade: number
  cool: number
  burn: number
  soot: number
  expansion: number
  flicker: number
  floor: boolean
  seed: number
}

const COMMON = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
layout(location = 0) out highp vec4 pc_fragColor;
#define gl_FragColor pc_fragColor
uniform ivec3 uN;
uniform int uTX;
uniform sampler2D uSolid;
uniform sampler2D uEmit;
uniform int uFloor;
ivec2 texelOf(ivec3 c) { return ivec2(c.x + (c.z % uTX) * uN.x, c.y + (c.z / uTX) * uN.y); }
ivec3 here() {
  ivec2 a = ivec2(gl_FragCoord.xy);
  int tx = a.x / uN.x, ty = a.y / uN.y;
  return ivec3(a.x - tx * uN.x, a.y - ty * uN.y, ty * uTX + tx);
}
bool inside(ivec3 c) { return all(greaterThanEqual(c, ivec3(0))) && all(lessThan(c, uN)); }
vec4 at(sampler2D t, ivec3 c) { return texelFetch(t, texelOf(clamp(c, ivec3(0), uN - 1)), 0); }
bool solid(ivec3 c) {
  if (c.y < 0) return uFloor == 1;
  if (!inside(c)) return false;
  return texelFetch(uSolid, texelOf(c), 0).r > 0.5;
}
float emitAt(ivec3 c) { return texelFetch(uEmit, texelOf(c), 0).r; }
vec4 tri(sampler2D t, vec3 p) {
  p = clamp(p - 0.5, vec3(0.0), vec3(uN - 1));
  ivec3 i = min(ivec3(floor(p)), uN - 1);
  vec3 f = p - vec3(i);
  ivec3 j = min(i + 1, uN - 1);
  vec4 a = mix(texelFetch(t, texelOf(ivec3(i.x, i.y, i.z)), 0), texelFetch(t, texelOf(ivec3(j.x, i.y, i.z)), 0), f.x);
  vec4 b = mix(texelFetch(t, texelOf(ivec3(i.x, j.y, i.z)), 0), texelFetch(t, texelOf(ivec3(j.x, j.y, i.z)), 0), f.x);
  vec4 c = mix(texelFetch(t, texelOf(ivec3(i.x, i.y, j.z)), 0), texelFetch(t, texelOf(ivec3(j.x, i.y, j.z)), 0), f.x);
  vec4 d = mix(texelFetch(t, texelOf(ivec3(i.x, j.y, j.z)), 0), texelFetch(t, texelOf(ivec3(j.x, j.y, j.z)), 0), f.x);
  return mix(mix(a, b, f.y), mix(c, d, f.y), f.z);
}
uniform float uSeed;
float hash(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419) + uSeed);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float noise(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
const ivec3 X = ivec3(1, 0, 0), Y = ivec3(0, 1, 0), Z = ivec3(0, 0, 1);
#define CELL ivec3 c = here(); if (c.z >= uN.z) { gl_FragColor = vec4(0.0); return; }
`

const VERTEX = /* glsl */ `void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`

const CURL = /* glsl */ `
uniform sampler2D uVel;
void main() {
  CELL
  vec3 l = at(uVel, c - X).xyz, r = at(uVel, c + X).xyz;
  vec3 d = at(uVel, c - Y).xyz, u = at(uVel, c + Y).xyz;
  vec3 b = at(uVel, c - Z).xyz, f = at(uVel, c + Z).xyz;
  vec3 w = 0.5 * vec3((u.z - d.z) - (f.y - b.y), (f.x - b.x) - (r.z - l.z), (r.y - l.y) - (u.x - d.x));
  gl_FragColor = vec4(w, length(w));
}`

const FORCES = /* glsl */ `
uniform sampler2D uVel, uScal, uCurl;
uniform float uDt, uTime, uBuoy, uHeavy, uVort, uTurb, uFreq, uDrag, uOn;
uniform vec3 uWind, uPush;
void main() {
  CELL
  if (solid(c)) { gl_FragColor = vec4(0.0); return; }
  vec3 v = at(uVel, c).xyz;
  vec4 s = at(uScal, c);
  v.y += uDt * (uBuoy * s.g - uHeavy * s.r);
  // Vorticity confinement: puts back the swirls the grid smooths away.
  vec3 g = 0.5 * vec3(at(uCurl, c + X).w - at(uCurl, c - X).w, at(uCurl, c + Y).w - at(uCurl, c - Y).w, at(uCurl, c + Z).w - at(uCurl, c - Z).w);
  float gl = length(g);
  if (gl > 1e-5) v += uDt * uVort * cross(g / gl, at(uCurl, c).xyz);
  // Noise stirs where there is smoke or heat.
  vec3 p = (vec3(c) + 0.5) * uFreq + vec3(0.0, -uTime * 0.7, uTime * 0.31);
  vec3 n = vec3(noise(p), noise(p + 17.3), noise(p + 41.9)) - 0.5;
  v += uDt * uTurb * 2.0 * n * clamp(s.r + s.g, 0.0, 1.0);
  // The air moves with the wind.
  v += (uWind - v) * (1.0 - exp(-uDrag * uDt));
  float e = emitAt(c) * uOn;
  if (e > 0.0 && dot(uPush, uPush) > 0.0) v = mix(v, uPush, e);
  gl_FragColor = vec4(v, 0.0);
}`

const DIVERGENCE = /* glsl */ `
uniform sampler2D uVel;
uniform float uExpand, uOn;
vec3 nv(ivec3 n, vec3 vc) {
  if (solid(n)) return vec3(0.0);
  if (!inside(n)) return vc;
  return at(uVel, n).xyz;
}
void main() {
  CELL
  if (solid(c)) { gl_FragColor = vec4(0.0); return; }
  vec3 vc = at(uVel, c).xyz;
  float div = 0.5 * ((nv(c + X, vc).x - nv(c - X, vc).x) + (nv(c + Y, vc).y - nv(c - Y, vc).y) + (nv(c + Z, vc).z - nv(c - Z, vc).z));
  // A burst: the emitter pushes air out in every direction.
  div -= uExpand * emitAt(c) * uOn;
  gl_FragColor = vec4(div, 0.0, 0.0, 0.0);
}`

const PRESSURE_AT = /* glsl */ `
// Walls mirror the pressure; the open sides and top hold it at zero, so smoke can leave.
float np(sampler2D t, ivec3 n, float pc) {
  if (solid(n)) return pc;
  if (!inside(n)) return 0.0;
  return at(t, n).r;
}`

const JACOBI = /* glsl */ `
uniform sampler2D uP, uDiv;
${PRESSURE_AT}
void main() {
  CELL
  if (solid(c)) { gl_FragColor = vec4(0.0); return; }
  float pc = at(uP, c).r;
  float sum = np(uP, c + X, pc) + np(uP, c - X, pc) + np(uP, c + Y, pc) + np(uP, c - Y, pc) + np(uP, c + Z, pc) + np(uP, c - Z, pc);
  gl_FragColor = vec4((sum - at(uDiv, c).r) / 6.0, 0.0, 0.0, 0.0);
}`

const PROJECT = /* glsl */ `
uniform sampler2D uVel, uP;
${PRESSURE_AT}
void main() {
  CELL
  if (solid(c)) { gl_FragColor = vec4(0.0); return; }
  float pc = at(uP, c).r;
  vec3 g = 0.5 * vec3(np(uP, c + X, pc) - np(uP, c - X, pc), np(uP, c + Y, pc) - np(uP, c - Y, pc), np(uP, c + Z, pc) - np(uP, c - Z, pc));
  vec3 v = at(uVel, c).xyz - g;
  // Nothing flows into a wall.
  if (solid(c + X) && v.x > 0.0) v.x = 0.0;
  if (solid(c - X) && v.x < 0.0) v.x = 0.0;
  if (solid(c + Y) && v.y > 0.0) v.y = 0.0;
  if (solid(c - Y) && v.y < 0.0) v.y = 0.0;
  if (solid(c + Z) && v.z > 0.0) v.z = 0.0;
  if (solid(c - Z) && v.z < 0.0) v.z = 0.0;
  gl_FragColor = vec4(v, 0.0);
}`

const SCALARS = /* glsl */ `
uniform sampler2D uVel, uScal;
uniform float uDt, uTime, uFade, uCool, uBurn, uSoot, uDensity, uHeat, uFuel, uOn, uFlicker;
void main() {
  CELL
  if (solid(c)) { gl_FragColor = vec4(0.0); return; }
  vec3 v = at(uVel, c).xyz;
  // r smoke, g heat, b flame (unburnt fuel).
  vec4 s = max(tri(uScal, vec3(c) + 0.5 - uDt * v), vec4(0.0));
  float burn = s.b * (1.0 - exp(-uBurn * uDt));
  s.b -= burn;
  s.r += burn * uSoot;
  s.g += burn * 0.6;
  s.r *= exp(-uFade * uDt);
  s.g *= exp(-uCool * uDt);
  float e = emitAt(c) * uOn;
  if (e > 0.0) {
    e *= 1.0 - uFlicker + uFlicker * 2.0 * noise(vec3(c) * 0.35 + vec3(0.0, -uTime * 6.0, uTime * 2.0));
    s.r = max(s.r, e * uDensity);
    s.g = max(s.g, e * uHeat);
    s.b = max(s.b, e * uFuel);
  }
  // Whatever reaches an open side fades out over its last cells.
  ivec3 m = min(c, uN - 1 - c);
  float edge = float(min(min(m.x, m.z), uN.y - 1 - c.y));
  if (uFloor == 0) edge = min(edge, float(c.y));
  s *= clamp(edge / 2.0, 0.0, 1.0);
  gl_FragColor = s;
}`

const ADVECT = /* glsl */ `
uniform sampler2D uVel;
uniform float uDt;
void main() {
  CELL
  if (solid(c)) { gl_FragColor = vec4(0.0); return; }
  vec3 v = at(uVel, c).xyz;
  gl_FragColor = vec4(tri(uVel, vec3(c) + 0.5 - uDt * v).xyz, 0.0);
}`

const COPY = /* glsl */ `
uniform sampler2D uSrc;
void main() { gl_FragColor = texelFetch(uSrc, ivec2(gl_FragCoord.xy), 0); }`

const DISPLAY = /* glsl */ `
uniform sampler2D uScal;
uniform int uLayer, uSteps;
uniform vec3 uLight;
uniform float uSigma;
void main() {
  ivec3 c = ivec3(int(gl_FragCoord.x), int(gl_FragCoord.y), uLayer);
  vec4 s = at(uScal, c);
  // How much smoke lies between this cell and the light.
  float depth = 0.0;
  vec3 p = vec3(c) + 0.5;
  for (int i = 1; i <= 96; i++) {
    if (i > uSteps) break;
    vec3 q = p + uLight * (float(i) * 1.5);
    if (any(lessThan(q, vec3(0.0))) || any(greaterThan(q, vec3(uN)))) break;
    depth += tri(uScal, q).r;
  }
  gl_FragColor = vec4(s.rgb, exp(-uSigma * depth * 1.5));
}`

/** Cells' smoke, heat and flame for the answer: read off the GPU once. */
export interface SimRead {
  n: [number, number, number]
  /** n[0]·n[1]·n[2] cells × (smoke, heat, flame, 0), x fastest, then y, then z. */
  cells: Float32Array
}

type RT = WebGLRenderTarget

function target(w: number, h: number): RT {
  const t = new WebGLRenderTarget(w, h, { type: FloatType, format: RGBAFormat, minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: false, stencilBuffer: false })
  t.texture.generateMipmaps = false
  return t
}

/** How the grid's slices tile the atlas. */
export function atlasLayout(n: [number, number, number]): { tx: number; ty: number; w: number; h: number } {
  const [nx, ny, nz] = n
  let tx = Math.max(1, Math.ceil(Math.sqrt((nz * ny) / nx)))
  tx = Math.min(nz, Math.max(1, tx))
  const ty = Math.ceil(nz / tx)
  return { tx, ty, w: nx * tx, h: ny * ty }
}

/** Packs a cell mask (x fastest, then y, then z) into the atlas, one byte per texel. */
function packMask(mask: Uint8Array, n: [number, number, number], tx: number, w: number, h: number): DataTexture {
  const [nx, ny, nz] = n
  const data = new Uint8Array(w * h)
  for (let z = 0; z < nz; z++) {
    const ox = (z % tx) * nx, oy = Math.floor(z / tx) * ny
    for (let y = 0; y < ny; y++) {
      const row = (oy + y) * w + ox
      const src = (z * ny + y) * nx
      // Bytes read back as 0..1 in the shaders: a marked cell is 255.
      for (let x = 0; x < nx; x++) data[row + x] = mask[src + x] ? 255 : 0
    }
  }
  const t = new DataTexture(data, w, h, RedFormat, UnsignedByteType)
  t.minFilter = NearestFilter
  t.magFilter = NearestFilter
  t.generateMipmaps = false
  t.unpackAlignment = 1
  t.needsUpdate = true
  return t
}

interface State {
  vel: RT
  scal: RT
  p: RT
  frame: number
}

const MAX_CHECKPOINT_BYTES = 192 * 1024 * 1024

export class SmokeSim {
  readonly n: [number, number, number]
  readonly frames: number
  private readonly layout: ReturnType<typeof atlasLayout>
  private readonly quad = new FullScreenQuad()
  private readonly mats: Record<'curl' | 'forces' | 'divergence' | 'jacobi' | 'project' | 'scalars' | 'advect' | 'display' | 'copy', ShaderMaterial>
  private readonly solid: DataTexture
  private readonly emit: DataTexture
  private vel: [RT, RT]
  private scal: [RT, RT]
  private p: [RT, RT]
  private readonly div: RT
  private readonly curl: RT
  private frame = 0
  private readonly checkpoints: State[] = []
  private readonly every: number
  private volume: WebGL3DRenderTarget | null = null
  private shown = { frame: -1, light: '' }
  private disposed = false
  /** Milliseconds spent stepping, all told. */
  stepMs = 0

  constructor(
    private readonly r: WebGLRenderer,
    readonly params: SimParams,
    frames: number,
    emitMask: Uint8Array,
    solidMask: Uint8Array
  ) {
    this.n = params.n
    this.frames = Math.max(1, frames)
    this.layout = atlasLayout(this.n)
    const { w, h, tx } = this.layout
    this.solid = packMask(solidMask, this.n, tx, w, h)
    this.emit = packMask(emitMask, this.n, tx, w, h)
    this.vel = [target(w, h), target(w, h)]
    this.scal = [target(w, h), target(w, h)]
    this.p = [target(w, h), target(w, h)]
    this.div = target(w, h)
    this.curl = target(w, h)
    const base = {
      uN: { value: this.n.slice() },
      uTX: { value: tx },
      uSolid: { value: this.solid },
      uEmit: { value: this.emit },
      uFloor: { value: params.floor ? 1 : 0 },
      uSeed: { value: ((params.seed * 0.618034) % 1) * 7.0 }
    }
    const make = (body: string, extra: Record<string, { value: unknown }>): ShaderMaterial =>
      new ShaderMaterial({
        glslVersion: GLSL3,
        vertexShader: VERTEX,
        fragmentShader: COMMON + body,
        uniforms: { ...base, ...extra },
        depthTest: false,
        depthWrite: false
      })
    const v = (x: unknown): { value: unknown } => ({ value: x })
    this.mats = {
      curl: make(CURL, { uVel: v(null) }),
      forces: make(FORCES, {
        uVel: v(null), uScal: v(null), uCurl: v(null), uDt: v(0), uTime: v(0), uBuoy: v(params.buoyancy), uHeavy: v(params.weight),
        uVort: v(params.vorticity), uTurb: v(params.turbulence), uFreq: v(params.frequency), uDrag: v(params.drag), uOn: v(0),
        uWind: v(new Vector3(...params.wind)), uPush: v(new Vector3(...params.push))
      }),
      divergence: make(DIVERGENCE, { uVel: v(null), uExpand: v(params.expansion), uOn: v(0) }),
      jacobi: make(JACOBI, { uP: v(null), uDiv: v(null) }),
      project: make(PROJECT, { uVel: v(null), uP: v(null) }),
      scalars: make(SCALARS, {
        uVel: v(null), uScal: v(null), uDt: v(0), uTime: v(0), uFade: v(params.fade), uCool: v(params.cool), uBurn: v(params.burn),
        uSoot: v(params.soot), uDensity: v(params.density), uHeat: v(params.heat), uFuel: v(params.fuel), uOn: v(0), uFlicker: v(params.flicker)
      }),
      advect: make(ADVECT, { uVel: v(null), uDt: v(0) }),
      display: make(DISPLAY, { uScal: v(null), uLayer: v(0), uSteps: v(48), uLight: v(new Vector3(0, 1, 0)), uSigma: v(0.05) }),
      copy: make(COPY, { uSrc: v(null) })
    }
    // Checkpoints: as many as fit the budget, spread over the run.
    const bytes = w * h * 16 * 3
    const most = Math.max(1, Math.floor(MAX_CHECKPOINT_BYTES / bytes))
    this.every = Math.max(8, Math.ceil(this.frames / most))
    this.clearAll()
  }

  get atFrame(): number {
    return this.frame
  }

  /** Frees the GPU memory. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const t of [...this.vel, ...this.scal, ...this.p, this.div, this.curl]) t.dispose()
    for (const c of this.checkpoints) for (const t of [c.vel, c.scal, c.p]) t.dispose()
    this.checkpoints.length = 0
    this.volume?.dispose()
    this.solid.dispose()
    this.emit.dispose()
    for (const m of Object.values(this.mats)) m.dispose()
    this.quad.dispose()
  }

  /** Runs `fn` with the renderer's target and clearing as the caller had them. */
  private guarded<T>(fn: () => T): T {
    const r = this.r
    const before = r.getRenderTarget()
    const face = r.getActiveCubeFace(), level = r.getActiveMipmapLevel()
    const autoClear = r.autoClear
    const xr = r.xr.enabled
    r.autoClear = false
    r.xr.enabled = false
    try {
      return fn()
    } finally {
      r.setRenderTarget(before, face, level)
      r.autoClear = autoClear
      r.xr.enabled = xr
    }
  }

  private draw(mat: ShaderMaterial, out: RT): void {
    this.quad.material = mat
    this.r.setRenderTarget(out)
    this.quad.render(this.r)
  }

  private clearAll(): void {
    this.guarded(() => {
      const r = this.r
      const colour = r.getClearColor(new Color())
      const alpha = r.getClearAlpha()
      r.setClearColor(0x000000, 0)
      for (const t of [...this.vel, ...this.scal, ...this.p, this.div, this.curl]) {
        r.setRenderTarget(t)
        r.clear(true, false, false)
      }
      r.setClearColor(colour, alpha)
    })
    this.frame = 0
    this.shown.frame = -1
  }

  /** One frame: `substeps` solver steps. */
  private stepFrame(): void {
    const P = this.params
    const dt = 1 / P.fps / P.substeps
    const on = this.frame >= P.emitFrom && this.frame < P.emitTo ? 1 : 0
    const m = this.mats
    for (let s = 0; s < P.substeps; s++) {
      const time = (this.frame + s / P.substeps) / P.fps
      // Curl, then the forces.
      m.curl.uniforms.uVel.value = this.vel[0].texture
      this.draw(m.curl, this.curl)
      const f = m.forces.uniforms
      f.uVel.value = this.vel[0].texture
      f.uScal.value = this.scal[0].texture
      f.uCurl.value = this.curl.texture
      f.uDt.value = dt
      f.uTime.value = time
      f.uOn.value = on
      this.draw(m.forces, this.vel[1])
      this.vel.reverse()
      // Make the flow divergence free.
      m.divergence.uniforms.uVel.value = this.vel[0].texture
      m.divergence.uniforms.uOn.value = on
      this.draw(m.divergence, this.div)
      m.jacobi.uniforms.uDiv.value = this.div.texture
      for (let i = 0; i < P.iterations; i++) {
        m.jacobi.uniforms.uP.value = this.p[0].texture
        this.draw(m.jacobi, this.p[1])
        this.p.reverse()
      }
      m.project.uniforms.uVel.value = this.vel[0].texture
      m.project.uniforms.uP.value = this.p[0].texture
      this.draw(m.project, this.vel[1])
      this.vel.reverse()
      // Carry smoke, heat and flame along; burn; emit.
      const sc = m.scalars.uniforms
      sc.uVel.value = this.vel[0].texture
      sc.uScal.value = this.scal[0].texture
      sc.uDt.value = dt
      sc.uTime.value = time
      sc.uOn.value = on
      this.draw(m.scalars, this.scal[1])
      this.scal.reverse()
      // The flow carries itself along.
      m.advect.uniforms.uVel.value = this.vel[0].texture
      m.advect.uniforms.uDt.value = dt
      this.draw(m.advect, this.vel[1])
      this.vel.reverse()
    }
    this.frame++
  }

  /** An exact copy, texel for texel. */
  private copy(from: RT, to: RT): void {
    this.mats.copy.uniforms.uSrc.value = from.texture
    this.draw(this.mats.copy, to)
  }

  private save(): void {
    if (this.checkpoints.some((c) => c.frame === this.frame)) return
    const { w, h } = this.layout
    const c: State = { vel: target(w, h), scal: target(w, h), p: target(w, h), frame: this.frame }
    this.copy(this.vel[0], c.vel)
    this.copy(this.scal[0], c.scal)
    this.copy(this.p[0], c.p)
    this.checkpoints.push(c)
    this.checkpoints.sort((a, b) => a.frame - b.frame)
  }

  private restore(c: State): void {
    this.copy(c.vel, this.vel[0])
    this.copy(c.scal, this.scal[0])
    this.copy(c.p, this.p[0])
    this.frame = c.frame
    this.shown.frame = -1
  }

  /** Brings the simulation to `frame` (0 is the empty start), from the nearest checkpoint when it has to go back. */
  stepTo(frame: number): void {
    if (this.disposed) return
    const want = Math.max(0, Math.min(this.frames, Math.round(frame)))
    if (want === this.frame) return
    const t0 = performance.now()
    this.guarded(() => {
      if (want < this.frame) {
        let best: State | null = null
        for (const c of this.checkpoints) if (c.frame <= want && (!best || c.frame > best.frame)) best = c
        if (best) this.restore(best)
        else this.clearAll()
      } else {
        // Forward from a checkpoint that is nearer than where we are.
        let best: State | null = null
        for (const c of this.checkpoints) if (c.frame <= want && c.frame > this.frame && (!best || c.frame > best.frame)) best = c
        if (best) this.restore(best)
      }
      // Catching up many frames at once: the desktop gets its turns in between.
      const pace = want - this.frame > 2 ? new Pacer(this.r) : null
      while (this.frame < want) {
        this.stepFrame()
        pace?.after()
        if (this.frame % this.every === 0) this.save()
      }
    })
    this.stepMs += performance.now() - t0
  }

  /**
   * The current frame as a 3D texture for drawing: smoke, heat, flame and,
   * in alpha, the light that reaches each cell along `light` (a direction in
   * grid terms). `sigma` is the smoke's thickness per cell.
   */
  volumeTexture(light: Vector3, sigma: number): Data3DTexture {
    const [nx, ny, nz] = this.n
    if (!this.volume) {
      this.volume = new WebGL3DRenderTarget(nx, ny, nz, { type: HalfFloatType, format: RGBAFormat, depthBuffer: false, stencilBuffer: false })
      const t = this.volume.texture
      t.minFilter = LinearFilter
      t.magFilter = LinearFilter
      t.wrapS = t.wrapT = t.wrapR = ClampToEdgeWrapping
      t.generateMipmaps = false
    }
    const key = `${light.x.toFixed(3)},${light.y.toFixed(3)},${light.z.toFixed(3)},${sigma.toFixed(4)}`
    if (this.shown.frame !== this.frame || this.shown.light !== key) {
      const d = this.mats.display.uniforms
      d.uScal.value = this.scal[0].texture
      d.uLight.value.copy(light).normalize()
      d.uSigma.value = sigma
      d.uSteps.value = Math.min(96, Math.ceil(Math.max(nx, ny, nz) / 1.5))
      this.guarded(() => {
        this.quad.material = this.mats.display
        for (let z = 0; z < nz; z++) {
          d.uLayer.value = z
          this.r.setRenderTarget(this.volume!, z)
          this.quad.render(this.r)
        }
      })
      this.shown = { frame: this.frame, light: key }
    }
    return this.volume.texture as unknown as Data3DTexture
  }

  /** The current frame's cells, read back from the GPU. */
  read(): SimRead {
    const { w, h, tx } = this.layout
    const [nx, ny, nz] = this.n
    const atlas = new Float32Array(w * h * 4)
    this.guarded(() => this.r.readRenderTargetPixels(this.scal[0], 0, 0, w, h, atlas))
    const cells = new Float32Array(nx * ny * nz * 4)
    for (let z = 0; z < nz; z++) {
      const ox = (z % tx) * nx, oy = Math.floor(z / tx) * ny
      for (let y = 0; y < ny; y++) {
        const src = ((oy + y) * w + ox) * 4
        cells.set(atlas.subarray(src, src + nx * 4), ((z * ny + y) * nx) * 4)
      }
    }
    return { n: this.n, cells }
  }
}
