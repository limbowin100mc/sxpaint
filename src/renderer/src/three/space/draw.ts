// Draws the 3D space with the renderer every 3D layer shares, so a scene's
// meshes and pictures are on the graphics card once: the scene in one of its
// looks, the floor grid, the outline round what is selected, and what is
// under the pointer.

import {
  Color, DoubleSide, FloatType, LinearFilter, Matrix3, NearestFilter, NoBlending, NormalBlending, OrthographicCamera, PerspectiveCamera, RGBAFormat, ShaderMaterial, Vector2,
  Vector3, WebGLRenderTarget, type Box3, type Material, type Mesh, type Object3D, type WebGLRenderer
} from 'three'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import type { SceneLayer } from '../scene-layer'
import { flyAxes, flyEye, flyMatrix, gridStep, reach, split, squareView, type Fly } from './fly'

export type SpaceLook = 'lines' | 'grey' | 'colour' | 'light'

/** The space's own ground, as shown on the screen. */
export const GROUND = '#3b3b3b'

/** A vertex stage that puts meshes, copies and boned shapes where every other material does. */
const VERTEX = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>
varying vec3 vN;
varying vec3 vP;
void main() {
  #include <beginnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <defaultnormal_vertex>
  #include <begin_vertex>
  #include <skinning_vertex>
  #include <project_vertex>
  vN = transformedNormal;
  vP = mvPosition.xyz;
}`

/** The normal toward the viewer, worked out from the surface where a mesh has none. */
const FACING = /* glsl */ `
varying vec3 vN;
varying vec3 vP;
vec3 facing() {
  vec3 n = dot(vN, vN) > 1e-12 ? normalize(vN) : normalize(cross(dFdx(vP), dFdy(vP)));
  return gl_FrontFacing ? n : -n;
}`

/** Everything in one grey under a soft light that comes along with the viewer: only the shape shows. */
const GREY = /* glsl */ `
${FACING}
void main() {
  vec3 n = facing();
  float key = max(0.0, dot(n, normalize(vec3(-0.45, 0.62, 0.64))));
  float fill = max(0.0, dot(n, normalize(vec3(0.72, -0.1, 0.5))));
  float back = max(0.0, dot(n, normalize(vec3(0.35, 0.75, -0.5))));
  float shine = pow(max(0.0, dot(n, normalize(vec3(-0.3, 0.45, 0.9)))), 24.0);
  float v = 0.1 + 0.47 * key + 0.13 * fill + 0.1 * back + 0.05 * shine;
  // Dips and folds read a little darker, edges that turn away as well.
  v *= mix(0.72, 1.0, smoothstep(0.0, 0.55, n.z));
  gl_FragColor = vec4(vec3(pow(v, 1.0 / 1.75)) * vec3(1.0, 0.995, 0.985), 1.0);
}`

/** The same soft light over squares, 16 to a side of the flat picture. */
const SQUARES = /* glsl */ `
${FACING}
varying vec2 vUv;
void main() {
  vec3 n = facing();
  vec2 p = vUv * 16.0, q = floor(p), w = max(fwidth(p), vec2(1e-6));
  // Softened over a pixel, and to an even grey where squares are smaller than that.
  vec2 e = clamp((abs(fract(p * 0.5) - 0.5) * 2.0 - 0.5) / w + 0.5, 0.0, 1.0);
  float c = mix(e.x + e.y - 2.0 * e.x * e.y, 0.5, smoothstep(0.5, 1.2, max(w.x, w.y)));
  vec3 tint = 0.5 + 0.5 * cos(6.2831853 * (vec3(0.0, 0.33, 0.67) + floor(q / 4.0).x * 0.17 + floor(q / 4.0).y * 0.31));
  vec3 ink = mix(vec3(0.24), vec3(0.8), c) * mix(vec3(1.0), tint, 0.35);
  float v = 0.35 + 0.65 * max(0.0, dot(n, normalize(vec3(-0.35, 0.5, 0.8))));
  gl_FragColor = vec4(ink * v, 1.0);
}`

/** The edges of every triangle, brighter where they face the viewer, so that a dense mesh still shows its shape. */
const LINES = /* glsl */ `
${FACING}
void main() {
  vec3 n = facing();
  float v = mix(0.2, 0.86, pow(clamp(n.z, 0.0, 1.0), 1.2));
  gl_FragColor = vec4(vec3(v), 1.0);
}`

const PICK = /* glsl */ `
uniform float uId;
varying vec3 vP;
void main() { gl_FragColor = vec4(uId, -vP.z, 0.0, 1.0); }`

const FLAT = /* glsl */ `
uniform vec4 uColor;
void main() { gl_FragColor = uColor; }`

const GRID_VERTEX = /* glsl */ `
varying vec2 vNdc;
void main() { vNdc = position.xy; gl_Position = vec4(position.xy, 0.0, 1.0); }`

/**
 * The floor, found by following each pixel's ray to it. Lines are a tenth as far apart each
 * time the view gets ten times nearer, fading in and out, so there is always a grid at the
 * size of what is being looked at. Positions come in two parts (fly.ts split) to stay exact.
 */
const GRID = /* glsl */ `
varying vec2 vNdc;
uniform vec2 uHalf;      // half the window, view pixels a unit away (or in the world, without perspective)
uniform mat3 uTurn;
uniform float uHeight;   // camera above the floor
uniform vec2 uLo, uHi;
uniform vec2 uDepth;     // the projection's depth terms
uniform bool uFlat;      // no perspective
uniform float uWall;     // 0: the floor. 1: front and back views, 2: side views: the grid stands facing the viewer
uniform float uStep;
uniform float uFade;
uniform vec3 uLine, uX, uY, uUp;

float lines(vec2 p, vec2 w, float s) {
  vec2 at = p / s + (s > uStep * 1.5 ? uHi / s : vec2(0.0));
  vec2 d = abs(fract(at + 0.5) - 0.5) * s / w;
  vec2 a = clamp(1.0 - d, 0.0, 1.0);
  // Lines closer than a few pixels only make a haze.
  a *= smoothstep(vec2(2.0), vec2(6.0), vec2(s) / w);
  return max(a.x, a.y);
}

void main() {
  vec3 from = uFlat ? uTurn * vec3(vNdc * uHalf, 0.0) : vec3(0.0);
  vec3 dir = uTurn * (uFlat ? vec3(0.0, 0.0, -1.0) : vec3(vNdc * uHalf, -1.0));
  vec2 rel;
  float t, slant = 1.0;
  if (uWall > 0.5) {
    rel = uWall < 1.5 ? from.xy : from.zy;
    t = 0.0;
  } else {
    if (abs(dir.y) < 1e-7) discard;
    t = -(uHeight + from.y) / dir.y;
    if (!uFlat && t <= 0.0) discard;
    rel = from.xz + dir.xz * t;
    slant = abs(normalize(dir).y);
  }
  vec2 p = rel + uLo;
  vec2 w = max(fwidth(rel), vec2(1e-9));
  float px = max(w.x, w.y);
  float level = log(px * 12.0) / log(10.0), whole = ceil(level), part = whole - level;
  float s = pow(10.0, whole);
  float a = max(lines(p, w, s) * 0.55 * smoothstep(0.0, 0.6, part), max(lines(p, w, s * 10.0) * mix(0.55, 1.0, part), lines(p, w, s * 100.0)));
  float away = uWall > 0.5 ? 1.0 : smoothstep(0.0, 0.1, slant) * (uFlat ? 1.0 : exp(-t * uFade));
  vec4 c = vec4(uLine, a * 0.62 * away);
  // The two lines through the middle: x red, depth green; standing up, the height is blue.
  vec2 mid = abs(p + uHi) / w;
  float ax = clamp(1.6 - mid.y, 0.0, 1.0), ay = clamp(1.6 - mid.x, 0.0, 1.0);
  vec3 across = uWall > 1.5 ? uY : uX, along = uWall > 0.5 ? uUp : uY;
  float keep = uWall > 0.5 ? 1.0 : max(away, smoothstep(0.0, 0.02, slant) * (uFlat ? 1.0 : exp(-t * uFade * 0.25)));
  c = mix(c, vec4(across, 0.85 * keep), ax);
  c = mix(c, vec4(along, 0.85 * keep), ay * (1.0 - ax));
  if (c.a < 0.004) discard;
  gl_FragColor = c;
  if (uWall > 0.5) gl_FragDepth = 0.99999;
  else {
    // A touch further than it is, so that what stands on the floor covers it.
    float z = -t * 1.0004, ndc = uFlat ? uDepth.x * z + uDepth.y : (uDepth.x * z + uDepth.y) / -z;
    gl_FragDepth = clamp(ndc * 0.5 + 0.5, 0.0, 0.99999);
  }
}`

/** The rim of a shape: covered by its neighbourhood, but not by itself. */
const RIM = /* glsl */ `
varying vec2 vNdc;
uniform sampler2D tMask;
uniform vec2 uTexel;
uniform float uWide;
uniform vec3 uMain, uOther;
void main() {
  vec2 uv = vNdc * 0.5 + 0.5;
  vec2 here = texture2D(tMask, uv).rg, round = vec2(0.0);
  for (int i = 0; i < 12; i++) {
    float a = float(i) * 0.5235988;
    round = max(round, texture2D(tMask, uv + vec2(cos(a), sin(a)) * uTexel * uWide).rg);
  }
  float one = round.r * (1.0 - here.r), more = round.g * (1.0 - here.g) * (1.0 - here.r);
  float a = max(one, more);
  if (a < 0.01) discard;
  gl_FragColor = vec4(mix(uOther, uMain, step(more, one)) * a, a);
}`

const OUTLINED = 7

const polygonMode = (r: WebGLRenderer): { polygonModeWEBGL(face: number, mode: number): void; LINE_WEBGL: number; FILL_WEBGL: number } | null =>
  r.getContext().getExtension('WEBGL_polygon_mode') as ReturnType<typeof polygonMode>

/** The axes' colours, as three numbers. */
const rgb = (hex: string): Vector3 => {
  const n = parseInt(hex.slice(1), 16)
  return new Vector3((n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255)
}
export const AXIS_HEX = { x: '#d9515f', y: '#83ab3a', z: '#4d83cc' } as const

export interface Pick {
  id: string | null
  /** The point of the scene there. */
  at: Vector3 | null
}

export class SpaceDraw {
  private grey = new ShaderMaterial({ vertexShader: VERTEX, fragmentShader: GREY, side: DoubleSide, toneMapped: false })
  private squares = new ShaderMaterial({ vertexShader: VERTEX.replace('varying vec3 vN;', 'varying vec3 vN;\nvarying vec2 vUv;').replace('  vP = mv', '  vUv = uv;\n  vP = mv'), fragmentShader: SQUARES, side: DoubleSide, toneMapped: false })
  private lines = new ShaderMaterial({ vertexShader: VERTEX, fragmentShader: LINES, side: DoubleSide, toneMapped: false })
  private flat = new ShaderMaterial({ vertexShader: VERTEX, fragmentShader: FLAT, side: DoubleSide, toneMapped: false, blending: NoBlending, uniforms: { uColor: { value: null } } })
  private grid = new ShaderMaterial({
    vertexShader: GRID_VERTEX, fragmentShader: GRID, transparent: true, depthWrite: false, toneMapped: false, blending: NormalBlending,
    uniforms: {
      uHalf: { value: new Vector2() }, uTurn: { value: new Matrix3() }, uHeight: { value: 0 }, uLo: { value: new Vector2() }, uHi: { value: new Vector2() }, uDepth: { value: new Vector2() },
      uFlat: { value: false }, uWall: { value: 0 }, uStep: { value: 1 }, uFade: { value: 0 }, uLine: { value: rgb('#686868') }, uX: { value: rgb('#b04450') }, uY: { value: rgb('#6f9130') }, uUp: { value: rgb('#456fa8') }
    }
  })
  private rim = new ShaderMaterial({
    vertexShader: GRID_VERTEX, fragmentShader: RIM, transparent: true, depthTest: false, depthWrite: false, toneMapped: false, premultipliedAlpha: true,
    uniforms: { tMask: { value: null }, uTexel: { value: new Vector2() }, uWide: { value: 2 }, uMain: { value: rgb('#ff9d2e') }, uOther: { value: rgb('#e8620f') } }
  })
  private quad = new FullScreenQuad()
  private mask: WebGLRenderTarget | null = null
  private spot: WebGLRenderTarget | null = null
  private ids: ShaderMaterial[] = []
  private persp = new PerspectiveCamera()
  private flatCam = new OrthographicCamera()

  /** The view as three.js takes it. */
  camera(f: Fly, w: number, h: number, scene: Box3 | null): PerspectiveCamera | OrthographicCamera {
    const { near, far } = reach(f, scene), tan = Math.tan((f.fov * Math.PI) / 360)
    let cam: PerspectiveCamera | OrthographicCamera
    if (f.ortho) {
      const c = (cam = this.flatCam), hh = f.dist * tan, hw = (hh * w) / Math.max(1, h)
      Object.assign(c, { left: -hw, right: hw, top: hh, bottom: -hh })
    } else {
      const c = (cam = this.persp)
      c.fov = f.fov
      c.aspect = w / Math.max(1, h)
    }
    cam.near = near
    cam.far = far
    cam.matrixAutoUpdate = false
    cam.matrix.copy(flyMatrix(f))
    cam.matrix.decompose(cam.position, cam.quaternion, cam.scale)
    cam.updateMatrixWorld(true)
    cam.updateProjectionMatrix()
    return cam
  }

  private size(r: WebGLRenderer, w: number, h: number): void {
    const now = r.getSize(new Vector2())
    if (now.x !== w || now.y !== h) r.setSize(w, h, false)
    r.setRenderTarget(null)
    r.setViewport(0, 0, w, h)
  }

  /** The scene in a look other than the traced one, with the grid, into the renderer's canvas. */
  scene(r: WebGLRenderer, scene: SceneLayer, f: Fly, w: number, h: number, o: { look: SpaceLook; box: Box3 | null; floor: number; grid: boolean; squares: boolean; still: boolean }): void {
    const cam = this.camera(f, w, h, o.box)
    this.size(r, w, h)
    const auto = r.autoClear, clear = r.getClearColor(new Color()), alpha = r.getClearAlpha()
    const poly = o.look === 'lines' ? polygonMode(r) : null, gl = r.getContext()
    try {
      r.setClearColor(new Color(GROUND), 1)
      r.clear(true, true, true)
      r.autoClear = false
      if (o.look === 'lines') {
        this.lines.wireframe = !poly
        poly?.polygonModeWEBGL(gl.FRONT_AND_BACK, poly.LINE_WEBGL)
      }
      scene.drawFree(r, cam, { plain: o.look === 'lines' ? this.lines : o.squares ? this.squares : o.look === 'grey' ? this.grey : undefined, still: o.still })
      poly?.polygonModeWEBGL(gl.FRONT_AND_BACK, poly.FILL_WEBGL)
      if (o.grid) this.drawGrid(r, f, cam, w, h, o.floor)
    } finally {
      poly?.polygonModeWEBGL(gl.FRONT_AND_BACK, poly.FILL_WEBGL)
      r.autoClear = auto
      r.setClearColor(clear, alpha)
    }
  }

  private drawGrid(r: WebGLRenderer, f: Fly, cam: PerspectiveCamera | OrthographicCamera, w: number, h: number, floor: number): void {
    const u = this.grid.uniforms, eye = flyEye(f), tan = Math.tan((f.fov * Math.PI) / 360), k = f.ortho ? f.dist : 1, at = f.ortho ? squareView(f) : null
    const wall = at === 'front' || at === 'back' ? 1 : at === 'left' || at === 'right' ? 2 : 0
    const s = gridStep(Math.max(f.dist, Math.abs(eye.y - floor))), a = split(wall === 2 ? eye.z : eye.x, s), b = split(wall ? eye.y - floor : eye.z, s)
    u.uHalf.value.set((tan * k * w) / Math.max(1, h), tan * k)
    u.uTurn.value.setFromMatrix4(cam.matrixWorld)
    u.uHeight.value = eye.y - floor
    u.uLo.value.set(a.lo, b.lo)
    u.uHi.value.set(a.hi, b.hi)
    u.uDepth.value.set(cam.projectionMatrix.elements[10], cam.projectionMatrix.elements[14])
    u.uFlat.value = f.ortho
    u.uWall.value = wall
    u.uStep.value = s
    // As far as it goes on: a good way past what is looked at.
    u.uFade.value = 1 / (Math.max(f.dist, Math.abs(eye.y - floor)) * 14)
    this.quad.material = this.grid
    this.quad.render(r)
  }

  /** The orange line round what is selected, on nothing, into the renderer's canvas. False when there is nothing to outline. */
  outline(r: WebGLRenderer, scene: SceneLayer, f: Fly, w: number, h: number, box: Box3 | null, main: string[], others: string[], wide: number): boolean {
    const groups = [others, main].map((ids) => ids.flatMap((id) => scene.shownMeshes(id).map((m) => m.mesh)))
    if (!groups[0].length && !groups[1].length) return false
    const cam = this.camera(f, w, h, box)
    if (!this.mask || this.mask.width !== w || this.mask.height !== h) {
      this.mask?.dispose()
      this.mask = new WebGLRenderTarget(w, h, { samples: 4, minFilter: LinearFilter, magFilter: LinearFilter, generateMipmaps: false })
    }
    const auto = r.autoClear, clear = r.getClearColor(new Color()), alpha = r.getClearAlpha()
    try {
      r.setRenderTarget(this.mask)
      r.setClearColor(0x000000, 0)
      r.clear(true, true, true)
      r.autoClear = false
      cam.layers.set(OUTLINED)
      groups.forEach((meshes, i) => {
        if (!meshes.length) return
        const lit: Object3D[] = []
        for (const m of meshes) m.traverse((n) => {
          // An object's children are its copies; another object is never one.
          if (n !== m && n.userData.objectId && n.userData.objectId !== m.userData.objectId) return
          n.layers.enable(OUTLINED)
          lit.push(n)
        })
        this.flat.uniforms.uColor.value = i ? [1, 0, 0, 1] : [0, 1, 0, 1]
        r.clearDepth()
        scene.drawFree(r, cam, { plain: this.flat, still: true })
        for (const n of lit) n.layers.disable(OUTLINED)
      })
      this.size(r, w, h)
      r.clear(true, true, true)
      this.rim.uniforms.tMask.value = this.mask.texture
      this.rim.uniforms.uTexel.value.set(1 / w, 1 / h)
      this.rim.uniforms.uWide.value = wide
      this.quad.material = this.rim
      this.quad.render(r)
    } finally {
      cam.layers.set(0)
      r.setRenderTarget(null)
      r.autoClear = auto
      r.setClearColor(clear, alpha)
    }
    return true
  }

  /** What is under a point of the window: the object there and where on it. Reads a few pixels round it, so thin things can be hit. */
  pick(r: WebGLRenderer, scene: SceneLayer, f: Fly, x: number, y: number, w: number, h: number, box: Box3 | null, wide = 2): Pick {
    const n = wide * 2 + 1, cam = this.camera(f, w, h, box)
    if (!this.spot || this.spot.width !== n) {
      this.spot?.dispose()
      this.spot = new WebGLRenderTarget(n, n, { type: FloatType, format: RGBAFormat, minFilter: NearestFilter, magFilter: NearestFilter, generateMipmaps: false })
    }
    const meshes = scene.shownMeshes(), was: [Mesh, Material | Material[]][] = []
    const auto = r.autoClear, clear = r.getClearColor(new Color()), alpha = r.getClearAlpha()
    const px = new Float32Array(n * n * 4)
    try {
      meshes.forEach(({ mesh }, i) => {
        const id = (this.ids[i] ??= new ShaderMaterial({ vertexShader: VERTEX, fragmentShader: PICK, side: DoubleSide, toneMapped: false, blending: NoBlending, uniforms: { uId: { value: i + 1 } } }))
        mesh.traverse((x) => {
          const m = x as Mesh
          if (!m.isMesh || (x !== mesh && x.userData.objectId && x.userData.objectId !== mesh.userData.objectId)) return
          was.push([m, m.material])
          m.material = id
        })
      })
      cam.setViewOffset(w, h, Math.round(x) - wide, Math.round(y) - wide, n, n)
      r.setRenderTarget(this.spot)
      r.setClearColor(0x000000, 0)
      r.clear(true, true, true)
      r.autoClear = false
      scene.drawFree(r, cam, { plain: undefined, still: true, bare: true })
      r.readRenderTargetPixels(this.spot, 0, 0, n, n, px)
    } finally {
      for (const [m, material] of was) m.material = material
      cam.clearViewOffset()
      r.setRenderTarget(null)
      r.autoClear = auto
      r.setClearColor(clear, alpha)
    }
    let best = -1, bestD = Infinity
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const k = (j * n + i) * 4
      if (!px[k]) continue
      const d = (i - wide) ** 2 + (j - wide) ** 2
      if (d < bestD) {
        bestD = d
        best = k
      }
    }
    if (best < 0) return { id: null, at: null }
    const col = (best / 4) % n, row = Math.floor(best / 4 / n), depth = px[best + 1]
    // The rows come from the bottom up.
    const sx = Math.round(x) + col - wide + 0.5, sy = Math.round(y) + wide - row + 0.5, { right, up, ahead } = flyAxes(f)
    const unit = (2 * Math.tan((f.fov * Math.PI) / 360) * (f.ortho ? f.dist : depth)) / h
    const at = flyEye(f).addScaledVector(ahead, depth).addScaledVector(right, (sx - w / 2) * unit).addScaledVector(up, (h / 2 - sy) * unit)
    return { id: meshes[Math.round(px[best]) - 1]?.id ?? null, at }
  }

  dispose(): void {
    for (const m of [this.grey, this.lines, this.flat, this.grid, this.rim, ...this.ids]) m.dispose()
    this.mask?.dispose()
    this.spot?.dispose()
    this.quad.dispose()
  }
}
