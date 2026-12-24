// Painting on a model: a stroke drawn flat (with sxpaint's own 2D brushes, on
// a canvas the size of the document) is projected through the camera onto the
// object's UV layout on the GPU. Each texel looks itself up in the stroke
// where it shows on screen; texels hidden behind other surfaces, or facing
// away, get nothing, and paint fades out on surfaces seen edge-on.

import {
  Color, DoubleSide, FloatType, LinearFilter, Matrix3, Mesh, NearestFilter, NoBlending, OrthographicCamera, RGBAFormat,
  Scene, ShaderMaterial, Texture, UnsignedByteType, Vector3, WebGLRenderTarget, type BufferGeometry, type PerspectiveCamera
} from 'three'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import { TILE_UV, tileUniform } from './bake'
import { getRenderer } from './renderer'
import { hop } from './slices'
import { bakeTile, usedTiles } from './tiles'

const DEPTH_VERT = /* glsl */ `
varying float vDepth;
void main() {
  vec4 view = modelViewMatrix * vec4(position, 1.0);
  vDepth = -view.z;
  gl_Position = projectionMatrix * view;
}`

const DEPTH_FRAG = /* glsl */ `
varying float vDepth;
// Closeness, not depth, so the clear value 0 means "nothing there".
void main() { gl_FragColor = vec4(1.0 / (1.0 + vDepth), 0.0, 0.0, 1.0); }`

const PROJECT_VERT = /* glsl */ `
uniform mat4 uModel;
uniform mat3 uNormal;
uniform vec3 uTile;
varying vec3 vWorld;
varying vec3 vN;
${TILE_UV}
void main() {
  vWorld = (uModel * vec4(position, 1.0)).xyz;
  vN = normalize(uNormal * normal);
  gl_Position = vec4(tileUv(uv, uTile) * 2.0 - 1.0, 0.0, 1.0);
}`

const PROJECT_FRAG = /* glsl */ `
uniform sampler2D uStroke;
uniform sampler2D uDepth;
uniform mat4 uView;
uniform mat4 uProj;
uniform vec3 uEye;
uniform float uBias;
varying vec3 vWorld;
varying vec3 vN;
void main() {
  vec4 view = uView * vec4(vWorld, 1.0);
  vec4 clip = uProj * view;
  vec3 ndc = clip.xyz / clip.w;
  if (clip.w <= 0.0 || abs(ndc.x) > 1.0 || abs(ndc.y) > 1.0) { gl_FragColor = vec4(0.0); return; }
  vec2 suv = ndc.xy * 0.5 + 0.5;
  // Hidden behind something nearer: no paint.
  float close = texture2D(uDepth, suv).r;
  float nearest = close > 0.0 ? 1.0 / close - 1.0 : 1e20;
  if (-view.z > nearest + uBias) { gl_FragColor = vec4(0.0); return; }
  vec3 toEye = normalize(uEye - vWorld);
  float facing = dot(normalize(vN), toEye);
  float fade = smoothstep(0.04, 0.3, facing);
  vec4 s = texture2D(uStroke, suv);
  gl_FragColor = vec4(s.rgb, s.a * fade);
}`

/** Where a stroke left anything: each pixel stands for a square of `uCell` texels. Reading a 4096 px picture back whole takes longer than all the rest. */
const FOUND_FRAG = /* glsl */ `
uniform sampler2D uPicture;
uniform int uCell;
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy) * uCell;
  float most = 0.0;
  for (int y = 0; y < uCell; y++) for (int x = 0; x < uCell; x++) most = max(most, texelFetch(uPicture, at + ivec2(x, y), 0).a);
  gl_FragColor = vec4(most > 0.0 ? 1.0 : 0.0);
}`
const FOUND = 256

export interface ProjectInput {
  camera: PerspectiveCamera
  /** Every shown mesh: anything nearer the camera hides the paint behind it. */
  meshes: Mesh[]
  /** The mesh painted on; its geometry must have the UVs the picture uses. */
  target: Mesh
  /** The stroke as drawn on the canvas (document size), straight alpha. */
  stroke: HTMLCanvasElement
  /** The paint picture's size. */
  size: number
  /** Texture tiles each way in the target's layout. Default 1. */
  grid?: number
  /** Gets the stroke as it lands: a piece of one tile's picture, whose top left corner is at x, y. What it leaves empty is skipped. */
  land(tile: number, x: number, y: number, piece: ImageData): void
}

/**
 * Projects a stroke onto the model's UVs: S x S RGBA pictures (straight alpha),
 * texel i at row i / S from the top, like the paint pictures. A large picture
 * comes in strips, and the window can answer between them.
 */
export async function projectStroke(p: ProjectInput): Promise<void> {
  const r = getRenderer()
  if (!r) throw new Error('Painting on 3D objects needs WebGL, which is not available.')
  const geometry = p.target.geometry as BufferGeometry
  if (!geometry.getAttribute('uv')) throw new Error('The object has no UV layout to paint on. Unwrap it first.')
  const W = p.stroke.width, H = p.stroke.height
  // What the camera sees nearest, at up to 2048 px.
  const k = Math.min(1, 2048 / Math.max(W, H))
  const depthT = new WebGLRenderTarget(Math.max(1, Math.round(W * k)), Math.max(1, Math.round(H * k)), {
    type: FloatType, format: RGBAFormat, minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: true, generateMipmaps: false
  })
  const outT = new WebGLRenderTarget(p.size, p.size, { type: UnsignedByteType, depthBuffer: false, generateMipmaps: false, minFilter: LinearFilter })
  const depthMat = new ShaderMaterial({ vertexShader: DEPTH_VERT, fragmentShader: DEPTH_FRAG, side: DoubleSide })
  const strokeTex = new Texture(p.stroke)
  strokeTex.needsUpdate = true
  strokeTex.minFilter = LinearFilter
  strokeTex.generateMipmaps = false
  // Copies: the view may move on before the last strip is read.
  const model = p.target.matrixWorld.clone()
  const box = geometry.boundingSphere ?? (geometry.computeBoundingSphere(), geometry.boundingSphere!)
  const scale = new Vector3().setFromMatrixScale(model)
  const radius = box.radius * Math.max(scale.x, scale.y, scale.z)
  const projMat = new ShaderMaterial({
    uniforms: {
      uStroke: { value: strokeTex },
      uDepth: { value: depthT.texture },
      uModel: { value: model },
      uNormal: { value: new Matrix3().getNormalMatrix(model) },
      uView: { value: p.camera.matrixWorldInverse.clone() },
      uProj: { value: p.camera.projectionMatrix.clone() },
      uTile: { value: new Vector3(0, 0, 1) },
      uEye: { value: new Vector3().setFromMatrixPosition(p.camera.matrixWorld) },
      uBias: { value: Math.max(0.5, radius * 0.02) }
    },
    vertexShader: PROJECT_VERT,
    fragmentShader: PROJECT_FRAG,
    side: DoubleSide,
    depthTest: false,
    depthWrite: false,
    blending: NoBlending
  })
  const depthScene = new Scene()
  for (const m of p.meshes) {
    const proxy = new Mesh(m.geometry, depthMat)
    proxy.matrixAutoUpdate = false
    proxy.matrix.copy(m.matrixWorld)
    proxy.matrixWorld.copy(m.matrixWorld)
    proxy.frustumCulled = false
    depthScene.add(proxy)
  }
  const uvScene = new Scene()
  const flat = new Mesh(geometry, projMat)
  flat.frustumCulled = false
  uvScene.add(flat)
  const uvCam = new OrthographicCamera(-1, 1, 1, -1, -1, 1)
  const S = p.size, grid = p.grid ?? 1
  // Others draw with this renderer between two strips, so each piece of work leaves it as it was.
  const work = (fn: () => void): void => {
    const prev = r.getRenderTarget(), alpha = r.getClearAlpha(), clearColor = r.getClearColor(new Color())
    try {
      r.setClearColor(0x000000, 0)
      fn()
    } finally {
      r.setRenderTarget(prev)
      r.setClearColor(clearColor, alpha)
    }
  }
  const strip = S <= 1024 ? S : (1024 * 1024) / S
  const cell = S / FOUND
  const foundT = S > 1024 ? new WebGLRenderTarget(FOUND, FOUND, { type: UnsignedByteType, depthBuffer: false, generateMipmaps: false, minFilter: NearestFilter, magFilter: NearestFilter }) : null
  const foundMat = new ShaderMaterial({ uniforms: { uPicture: { value: outT.texture }, uCell: { value: cell } }, vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }', fragmentShader: FOUND_FRAG, depthTest: false, depthWrite: false, blending: NoBlending })
  const foundQuad = new FullScreenQuad(foundMat)
  const found = new Uint8Array(FOUND * FOUND * 4)
  /** The columns a strip has anything in, from and to, or null. */
  const across = (y: number): [number, number] | null => {
    if (!foundT) return [0, S]
    let from = FOUND, to = 0
    for (let j = y / cell; j < (y + strip) / cell; j++) for (let i = 0; i < FOUND; i++) if (found[(j * FOUND + i) * 4]) {
      from = Math.min(from, i)
      to = Math.max(to, i + 1)
    }
    return to ? [from * cell, to * cell] : null
  }
  try {
    work(() => {
      r.setRenderTarget(depthT)
      r.clear()
      r.render(depthScene, p.camera)
    })
    let last = performance.now()
    for (const tile of usedTiles(geometry, grid)) {
      work(() => {
        projMat.uniforms.uTile.value.copy(tileUniform(bakeTile(tile, grid)))
        r.setRenderTarget(outT)
        r.clear()
        r.render(uvScene, uvCam)
        if (!foundT) return
        r.setRenderTarget(foundT)
        foundQuad.render(r)
        r.readRenderTargetPixels(foundT, 0, 0, FOUND, FOUND, found)
      })
      for (let y = 0; y < S; y += strip) {
        const span = across(y)
        if (!span) continue
        const [x, w] = [span[0], span[1] - span[0]]
        const px = new Uint8ClampedArray(w * strip * 4)
        work(() => r.readRenderTargetPixels(outT, x, y, w, strip, px))
        if (new Uint32Array(px.buffer).some((v) => v >>> 24 > 0)) p.land(tile, x, y, new ImageData(px, w, strip))
        if ((S <= 1024 && grid === 1) || performance.now() - last < 8) continue
        await hop()
        last = performance.now()
      }
    }
  } finally {
    depthT.dispose()
    outT.dispose()
    foundT?.dispose()
    foundMat.dispose()
    foundQuad.dispose()
    depthMat.dispose()
    projMat.dispose()
    strokeTex.dispose()
  }
}
