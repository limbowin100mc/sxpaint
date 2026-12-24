// The path tracer in the native core (native/src/tracer.cpp, native/shaders):
// this side turns a scene into its tables and gets the pictures back.
//
// Meshes, pictures and surroundings stay on the graphics card under numbers of
// their own. A scene is sent by those numbers; the core answers which ones it
// doesn't have (any more), and only those are sent, so turning the camera or
// changing a colour sends next to nothing.

import {
  DataTexture, DoubleSide, FloatType, HalfFloatType, LinearFilter, Matrix4, Mesh, NearestFilter, NoBlending, NoToneMapping, RGBAFormat, ShaderMaterial, SRGBColorSpace, UnsignedByteType, Vector3, WebGLRenderTarget,
  type BufferAttribute, type BufferGeometry, type Color, type InterleavedBufferAttribute, type Light, type MeshPhysicalMaterial, type MeshStandardMaterial, type PerspectiveCamera, type Texture, type WebGLRenderer
} from 'three'
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js'
import type { PathLight, PathRig } from './pathtrace'
import { traceCall } from '../engine/native'
import { NO_ROOM } from './near-light'
import { sizeOf, sourceOf, wantedPictures, type Picture } from './path-textures'
import { largestTexture, roundSize } from './texture-fit'
import { limits } from './resources'
import { breathe } from './slices'
import { scatterColor, underSkin, fogBoundary, type SssFog } from './sss'

/** Which of the three pictures: the objects, the floor with their shadows, the floor alone. */
export type LaneNo = 0 | 1 | 2

/** A mesh as one of the pictures shows it. */
export interface NativePart {
  /** Drawn once for each of these (PathRig). */
  copies?: Float32Array
  tints?: Float32Array
  mesh: Mesh
  material: MeshPhysicalMaterial | MeshStandardMaterial
  /** Unseen by the camera, but there for the light. */
  matte?: boolean
  whole?: Mesh | null
}

export interface NativeScene {
  lane: LaneNo
  parts: NativePart[]
  rig: PathRig
  camera: PerspectiveCamera
  /** Size of the whole frame, px. */
  w: number
  h: number
  /** Size of the objects' own picture: textures are as sharp as that needs, in every lane, so each is sent once. */
  view: { w: number; h: number }
  /** One of a row of pictures of a changing view: the card's pictures stay while they are less than twice too large, as sending others takes longer than tracing. */
  steady?: boolean
  region?: { x: number; y: number; w: number; h: number }
  bounces: number
  /** Samples that also note what the denoiser is told. */
  guides: number
}

// ── Numbers for what the card holds ────────────────────────────────────────

let nextId = 1
const known = new WeakMap<object, { look: string; id: number }>()

/** The number of a thing as it is now: another one once its `look` changes. */
function idOf(thing: object, look: string): number {
  const had = known.get(thing)
  if (had?.look === look) return had.id
  const id = nextId++
  known.set(thing, { look, id })
  return id
}

type Attr = BufferAttribute | InterleavedBufferAttribute
const versionOf = (a: Attr | null | undefined): string => (a ? `${a.count}.${'data' in a ? a.data.version : a.version}` : '-')

function geometryId(g: BufferGeometry): number {
  const a = (n: string): string => versionOf(g.getAttribute(n) as Attr | undefined)
  return idOf(g, [a('position'), a('normal'), a('uv'), a('tangent'), a('color'), versionOf(g.index), g.drawRange.start, g.drawRange.count].join('|'))
}

/** An attribute as plain floats, `size` to a corner; what it lacks is filled with ones. */
function floats(a: Attr, size: number): Float32Array {
  if (!('data' in a) && a.array instanceof Float32Array && a.itemSize === size && a.array.length === a.count * size) return a.array
  const out = new Float32Array(a.count * size).fill(1), n = Math.min(size, a.itemSize)
  for (let i = 0; i < a.count; i++) for (let k = 0; k < n; k++) out[i * size + k] = a.getComponent(i, k)
  return out
}

async function sendMesh(id: number, g: BufferGeometry): Promise<void> {
  if (!g.getAttribute('normal')) g.computeVertexNormals()
  const get = (n: string): Attr | undefined => g.getAttribute(n) as Attr | undefined
  const uv = get('uv'), tangent = get('tangent'), color = get('color'), vertices = get('position')!.count
  const parts: ArrayBufferView[] = [floats(get('position')!, 3), floats(get('normal')!, 3)]
  if (uv) parts.push(floats(uv, 2))
  if (tangent) parts.push(floats(tangent, 4))
  if (color) parts.push(floats(color, 4))
  let indices = 0
  const all = g.index?.count ?? vertices, from = Math.max(0, g.drawRange.start), to = Math.min(all, from + g.drawRange.count)
  if (g.index || from > 0 || to < all) {
    indices = Math.floor((to - from) / 3) * 3
    const ix = new Uint32Array(indices)
    for (let i = 0; i < indices; i++) ix[i] = g.index ? g.index.getX(from + i) : from + i
    parts.push(ix)
  }
  await traceCall({ op: 'rt_mesh', mesh: id, vertices, indices, uv: !!uv, tangent: !!tangent, color: !!color }, ...parts)
}

/** Whether a mesh has something in it at all: the core takes no empty ones. */
function solid(g: BufferGeometry): boolean {
  const n = g.index?.count ?? g.getAttribute('position')?.count ?? 0
  return Math.min(n - Math.max(0, g.drawRange.start), g.drawRange.count) >= 3
}

// ── Pictures ───────────────────────────────────────────────────────────────

// As the graphics card reads a texture: whatever it is made of, its rows from the bottom up.
// Colours stay in sRGB steps, which keep the dark ones apart in 8 bits.
const copy = new ShaderMaterial({
  uniforms: { map: { value: null as Texture | null }, srgb: { value: false } },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: `uniform sampler2D map; uniform bool srgb; varying vec2 vUv;
    void main() {
      vec4 c = texture2D(map, vUv);
      if (srgb) c.rgb = mix(c.rgb * 12.92, 1.055 * pow(max(c.rgb, 0.0), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c.rgb));
      gl_FragColor = c;
    }`,
  blending: NoBlending, depthTest: false, depthWrite: false, toneMapped: false
})
const quad = new FullScreenQuad(copy)

/** Draws a texture into a target of its own and reads it back without holding up the window. */
async function pixelsOf(r: WebGLRenderer, t: Texture, w: number, h: number, type: typeof FloatType | typeof UnsignedByteType): Promise<Uint8Array | Float32Array> {
  const target = new WebGLRenderTarget(w, h, { type, format: RGBAFormat, depthBuffer: false, generateMipmaps: false, minFilter: NearestFilter, magFilter: NearestFilter })
  const before = r.getRenderTarget(), toneMapping = r.toneMapping
  const had = (r.properties.get(t) as { __webglTexture?: unknown }).__webglTexture
  copy.uniforms.map.value = t
  copy.uniforms.srgb.value = type === UnsignedByteType && t.colorSpace === SRGBColorSpace
  try {
    r.toneMapping = NoToneMapping
    r.setRenderTarget(target)
    quad.render(r)
    r.setRenderTarget(before)
    const out = type === FloatType ? new Float32Array(w * h * 4) : new Uint8Array(w * h * 4)
    await r.readRenderTargetPixelsAsync(target, 0, 0, w, h, out)
    return out
  } finally {
    r.toneMapping = toneMapping
    r.setRenderTarget(before)
    copy.uniforms.map.value = null
    target.dispose()
    // A large picture sent to WebGL only for this.
    if (!had && w * h > 1024 * 1024 && !t.isRenderTargetTexture) t.dispose()
  }
}

/** How large a picture is sent: as large as it shows, never larger than it is. */
function sentSize(p: Picture, share: number): { w: number; h: number } {
  const { w, h } = sizeOf(p.texture)
  const most = Math.min(largestTexture(), p.full <= 1024 ? 1024 : Math.max(1024, roundSize(p.px, 1024, 16384))) * share
  const k = Math.min(1, most / Math.max(w, h))
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) }
}

// ── The surroundings ───────────────────────────────────────────────────────

const envId = (t: Texture): number => idOf(t.source, `env.${t.version}`)

async function sendEnv(r: WebGLRenderer, id: number, t: Texture): Promise<void> {
  const { width, height, data } = t.image as { width: number; height: number; data?: ArrayBufferView }
  const n = width * height * 4
  if (!t.isRenderTargetTexture && data instanceof Uint16Array && t.type === HalfFloatType && data.length === n) await traceCall({ op: 'rt_env', env: id, width, height, half: true }, data)
  else if (!t.isRenderTargetTexture && data instanceof Float32Array && data.length === n) await traceCall({ op: 'rt_env', env: id, width, height }, data)
  else await traceCall({ op: 'rt_env', env: id, width, height }, await pixelsOf(r, t, width, height, FloatType))
}

// ── Tables ─────────────────────────────────────────────────────────────────

/** Floats in a material (trace.hlsl Material). */
export const MATERIAL_FLOATS = 140
const PAINTED = 2, FLAT = 4, THIN = 8, MATTE = 16, CRAFTED = 32, LAID = 64
const PART_GLASS = 1, PART_BOTH_SIDES = 2, PART_HOLES = 4
/** Bits of the shader's version. */
const CRAFT = 1, EDGE = 2, DEEP = 4

const closedShapes = new WeakMap<BufferGeometry, { look: number; closed: boolean }>()

/** Whether a mesh has an inside: only then light can walk about in it. */
function hasInside(mesh: Mesh): boolean {
  const g = mesh.geometry, look = geometryId(g), had = closedShapes.get(g)
  if (had?.look === look) return had.closed
  const fog = fogBoundary(g, new Matrix4(), 0)
  fog?.dispose()
  closedShapes.set(g, { look, closed: !!fog })
  return !!fog
}

/** Writes a material into the table. Returns what the shader needs for it and how rays meet it. */
export function packMaterial(f: Float32Array, at: number, m: MeshPhysicalMaterial, picture: (t: Texture) => number, opts: { matte?: boolean; painted?: boolean; fog?: SssFog | null } = {}): { shader: number; glass: boolean; bothSides: boolean; holes: boolean } {
  const ints = new Int32Array(f.buffer, f.byteOffset, f.length)
  const v3 = (i: number, x: number, y: number, z: number): void => { f[at + i] = x; f[at + i + 1] = y; f[at + i + 2] = z }
  const color = (i: number, c: Color | undefined, k = 1): void => v3(i, (c?.r ?? 1) * k, (c?.g ?? 1) * k, (c?.b ?? 1) * k)
  const fog = m.userData.sss as SssFog | undefined, deep = !!fog && !!opts.fog
  // Without an inside it stands there as a solid of its colour.
  const transmission = fog && !deep ? 0 : (m.transmission ?? 0)
  const craft = m.userData.craftFloats as number[] | undefined
  const edge = m.clearcoatNormalScale && m.clearcoatNormalScale.y >= 10 ? m.clearcoatNormalScale.y - 10 : 0
  const far = m.attenuationDistance ?? Infinity
  // Picture numbers and layouts, in the order of the table's layout rows.
  const pictures: [Texture | null | undefined, number, number][] = [
    [m.map, 3, 52], [m.metalnessMap, 24, 60], [m.roughnessMap, 25, 68], [m.normalMap, 26, 76], [m.emissiveMap, 11, 84], [m.alphaMap, 27, 92], [m.clearcoatMap, 40, 100]
  ]
  let laid = false
  for (const [t, slot, row] of pictures) {
    ints[at + slot] = t ? picture(t) : -1
    if (!t) continue
    laid = true
    if (t.matrixAutoUpdate) t.updateMatrix()
    const e = t.matrix.elements
    f.set([e[0], e[3], e[6], 0, e[1], e[4], e[7], 0], at + row)
  }
  color(0, fog && !deep ? fog.look : m.color)
  color(4, m.attenuationColor)
  f[at + 7] = Number.isFinite(far) ? far : 0
  color(8, m.emissive, m.emissiveIntensity ?? 0)
  color(12, m.specularColor)
  f[at + 15] = m.specularIntensity ?? 1
  f.set([m.roughness, m.metalness, transmission, m.ior ?? 1.5, m.clearcoat ?? 0, m.clearcoatRoughness ?? 0, m.opacity, m.alphaTest], at + 16)
  f[at + 28] = m.normalScale?.x ?? 1
  f[at + 29] = m.normalScale?.y ?? 1
  f[at + 30] = m.anisotropy ?? 0
  f[at + 31] = m.anisotropyRotation ?? 0
  color(32, m.sheenColor)
  f[at + 35] = m.sheen ?? 0
  f[at + 36] = m.sheenRoughness ?? 0
  f[at + 37] = m.iridescence ?? 0
  f[at + 38] = m.iridescenceIOR ?? 1.3
  f[at + 39] = m.iridescenceThicknessMaximum ?? 400
  const thin = transmission > 0 && !(m.thickness > 0) && !Number.isFinite(far) && !deep
  ints[at + 41] = (opts.painted && m.vertexColors ? PAINTED : 0) | (m.flatShading ? FLAT : 0) | (thin ? THIN : 0) | (opts.matte ? MATTE : 0) | (craft ? CRAFTED : 0) | (laid || craft || m.anisotropy > 0 ? LAID : 0)
  f[at + 42] = edge
  f[at + 43] = deep ? opts.fog!.density : 0
  if (deep) {
    color(44, scatterColor(underSkin(opts.fog!.look, m.ior ?? 1.5)))
    color(48, opts.fog!.look)
  }
  if (craft) for (let i = 0; i < 8; i++) v3(108 + i * 4, craft[i * 3], craft[i * 3 + 1], craft[i * 3 + 2])
  return {
    shader: (craft ? CRAFT : 0) | (edge > 0 ? EDGE : 0) | (deep ? DEEP : 0),
    glass: transmission > 0,
    bothSides: m.side === DoubleSide || (transmission > 0 && !thin),
    holes: m.alphaTest > 0 || m.transparent
  }
}

const LIGHT_FLOATS = 20
const X = new Vector3(), Y = new Vector3(), Z = new Vector3(), P = new Vector3()

/**
 * The lights: the kinds in trace.hlsl. `lights` are the ones made for WebGL's
 * tracer (pathLights), so both take a scene's lights the same way.
 */
export function packLights(lights: Light[], given: PathLight[]): Float32Array {
  const out = new Float32Array(lights.length * LIGHT_FLOATS), ints = new Uint32Array(out.buffer)
  const bulbs = given.filter((l) => l.kind === 'point' && l.light.visible && l.light.intensity > 0)
  lights.forEach((l, i) => {
    const at = i * LIGHT_FLOATS
    const any = l as Light & { width: number; height: number; isCircular?: boolean; angle: number; penumbra: number; decay: number; distance: number; radius: number; target: Light }
    P.setFromMatrixPosition(l.matrixWorld)
    l.matrixWorld.extractBasis(X, Y, Z)
    const glow = [l.color.r * l.intensity, l.color.g * l.intensity, l.color.b * l.intensity]
    let kind = 0, area = 0, radius = 0, decay = 2, distance = 0, cone = 0, soft = 0
    if (l.type === 'RectAreaLight') {
      kind = any.isCircular ? 1 : 0
      X.multiplyScalar(any.width)
      Y.multiplyScalar(any.height)
      area = Z.crossVectors(X, Y).length() * (any.isCircular ? Math.PI / 4 : 1)
    } else if (l.type === 'SpotLight') {
      kind = 2
      radius = any.radius ?? 0
      decay = any.decay
      distance = any.distance
      cone = Math.cos(any.angle)
      soft = Math.cos(any.angle * (1 - any.penumbra))
      Z.setFromMatrixPosition(any.target.matrixWorld).subVectors(P, Z).normalize()
      X.set(Math.abs(Z.y) < 0.9 ? 0 : 1, Math.abs(Z.y) < 0.9 ? 1 : 0, 0).cross(Z).normalize()
      Y.crossVectors(Z, X)
    } else if (l.type === 'DirectionalLight') {
      kind = 3
      X.setFromMatrixPosition(any.target.matrixWorld).subVectors(P, X).normalize()
    } else {
      kind = 4
      radius = Math.max(0, bulbs.shift()?.spread ?? 0)
      decay = any.decay
      distance = any.distance
    }
    out.set([P.x, P.y, P.z, 0, X.x, X.y, X.z, area, Y.x, Y.y, Y.z, radius, ...glow, decay, distance, cone, soft, 0], at)
    ints[at + 3] = kind
  })
  return out
}

const ROWS = new Matrix4()
/** Row by row, as the shader takes matrices. */
const rows = (m: Matrix4): number[] => ROWS.copy(m).transpose().elements.slice()

// ── Requests ───────────────────────────────────────────────────────────────

/** Copies one scene takes. */
const MOST_PARTS = 1_000_000

/** A colour as the shader's tintOf reads it. */
export function packTint(r: number, g: number, b: number): number {
  const ten = (v: number): number => Math.round(Math.sqrt(Math.max(0, Math.min(1, v))) * 1023)
  return ((1 << 31) | (ten(b) << 20) | (ten(g) << 10) | ten(r)) >>> 0
}

/** Where the copy closest to the camera stands in the world: it needs its pictures the sharpest. */
export function nearestCopy(copies: Float32Array, world: Matrix4, camera: { matrixWorld: Matrix4 }): Matrix4 {
  const eye = new Vector3().setFromMatrixPosition(camera.matrixWorld).applyMatrix4(world.clone().invert())
  let best = 0, near = Infinity
  for (let i = 0; i < copies.length; i += 16) {
    const d = (copies[i + 12] - eye.x) ** 2 + (copies[i + 13] - eye.y) ** 2 + (copies[i + 14] - eye.z) ** 2
    if (d < near) {
      near = d
      best = i
    }
  }
  return new Matrix4().fromArray(copies, best).premultiply(world)
}

/** The size each picture was last asked for at. */
const sent = new WeakMap<object, Record<string, { w: number; h: number }>>()

/**
 * Hands a scene to the core, with whatever of it the card doesn't have yet.
 * False when `mine` said to stop meanwhile. The core keeps one scene per lane.
 */
export async function sendScene(r: WebGLRenderer, s: NativeScene, lights: Light[], mine: () => boolean): Promise<boolean> {
  const { rig, camera, w, h } = s, g = s.region
  const parts = s.parts.filter((p) => solid(p.mesh.geometry))
  // One row per material, however many meshes wear it: its fog and its colours at the corners belong to the mesh, though.
  const table = new Map<string, number>(), rowsOf: { m: MeshPhysicalMaterial; matte: boolean; painted: boolean; fog: SssFog | null }[] = []
  const at = parts.map((p) => {
    const m = p.material as MeshPhysicalMaterial, fog = m.userData.sss as SssFog | undefined
    // A shadow-only picture marks the materials instead (scene-layer.ts).
    const matte = !!p.matte || !!(m as { matte?: boolean }).matte
    const deep = !!fog && !matte && hasInside(p.whole ?? p.mesh), painted = !!p.mesh.geometry.getAttribute('color')
    const key = `${m.uuid}|${matte}|${deep}|${painted}`
    let i = table.get(key)
    if (i === undefined) {
      table.set(key, (i = rowsOf.length))
      rowsOf.push({ m, matte, painted, fog: deep ? fog! : null })
    }
    return i
  })

  const wanted = wantedPictures(parts.map((p) => {
    const m = new Mesh(p.mesh.geometry, p.material)
    m.uuid = p.mesh.uuid
    m.matrixWorld = p.copies ? nearestCopy(p.copies, p.mesh.matrixWorld, camera) : p.mesh.matrixWorld
    return m
  }), camera, s.view.w * (g?.w ?? 1), s.view.h * (g?.h ?? 1))
  // The pictures may take half of what sxpaint may use of the card; past that all are sent smaller.
  const most = (limits().videoMB / 2) * 1048576, used = [...new Set(wanted.values())]
  let share = 1
  while (share > 1 / 16 && used.reduce((n, p) => { const z = sentSize(p, share); return n + z.w * z.h * 4 }, 0) > most) share /= 2
  const pictures = new Map<number, { p: Picture; w: number; h: number }>()
  const picture = (t: Texture): number => {
    const p = wanted.get(sourceOf(t))
    if (!p) return -1
    let z = sentSize(p, share)
    const name = sourceOf(p.texture), last = sent.get(p.texture.source)?.[name]
    if (s.steady && share === 1 && last && last.w >= z.w && last.h >= z.h && last.w <= z.w * 2 && last.h <= z.h * 2) z = last
    sent.set(p.texture.source, { ...sent.get(p.texture.source), [name]: z })
    const id = idOf(p.texture.source, `${p.texture.version}.${p.texture.colorSpace}.${p.texture.flipY}.${z.w}x${z.h}`)
    pictures.set(id, { p, ...z })
    return id
  }

  const M = new Float32Array(rowsOf.length * MATERIAL_FLOATS)
  const looks = rowsOf.map((row, i) => packMaterial(M, i * MATERIAL_FLOATS, row.m, picture, row))
  const count = parts.reduce((n, p) => n + (p.copies ? p.copies.length / 16 : 1), 0)
  if (count > MOST_PARTS) throw new Error(`${count.toLocaleString('en')} copies are too many to trace: ${MOST_PARTS.toLocaleString('en')} at most.`)
  const I = new Float32Array(count * 16), ints = new Uint32Array(I.buffer)
  const geometries = new Map<number, BufferGeometry>()
  let shader = 0, row = 0
  parts.forEach((p, i) => {
    const id = geometryId(p.mesh.geometry), look = looks[at[i]]
    geometries.set(id, p.mesh.geometry)
    shader |= look.shader
    const flags = (look.glass ? PART_GLASS : 0) | (look.bothSides ? PART_BOTH_SIDES : 0) | (look.holes ? PART_HOLES : 0), w = p.mesh.matrixWorld.elements, c = p.copies, t = p.tints
    const n = c ? c.length / 16 : 1
    // Written out: there can be a million of them.
    for (let k = 0; k < n; k++, row += 16) {
      ints[row] = id
      ints[row + 1] = at[i]
      ints[row + 2] = flags
      ints[row + 3] = t ? packTint(t[k * 3], t[k * 3 + 1], t[k * 3 + 2]) : 0
      for (let r = 0; r < 3; r++) for (let j = 0; j < 4; j++) {
        const o = k * 16 + j * 4
        I[row + 4 + r * 4 + j] = c ? w[r] * c[o] + w[r + 4] * c[o + 1] + w[r + 8] * c[o + 2] + (j === 3 ? w[r + 12] : 0) : w[r + j * 4]
      }
    }
  })

  camera.updateMatrixWorld(true)
  const env = rig.environment && rig.envIntensity > 0 ? rig.environment : null, env_ = env ? envId(env) : 0
  const C = new Float32Array(64), ci = new Uint32Array(C.buffer)
  C.set(rows(camera.matrixWorld), 0)
  C.set(rows(camera.projectionMatrixInverse), 16)
  C.set(rig.room ?? NO_ROOM, 32)
  // The turn goes from the world into the picture: the transpose of three's own.
  const turn = new Matrix4().makeRotationFromEuler(rig.envRotation).elements
  C.set([turn[0], turn[1], turn[2], 0, turn[4], turn[5], turn[6], 0, turn[8], turn[9], turn[10], 0], 36)
  C.set(g ? [g.x * w, (1 - g.y - g.h) * h, g.w * w, g.h * h] : [0, 0, w, h], 48)
  ci.set([w, h, 0, 0, 0, s.bounces, 0], 52)
  C.set([env ? rig.envIntensity : 0, rig.lens?.radius ?? 0, rig.lens?.focus ?? 0], 59)
  ci.set([s.guides, 7], 62)
  const L = packLights(lights, rig.lights)

  const header = { op: 'rt_scene', lane: s.lane, parts: count, materials: rowsOf.length, lights: lights.length, env: env_, shader, memory: limits().videoMB }
  // A core that lost its card starts empty and asks for everything again; more than a few rounds means it keeps losing it.
  for (let round = 0; round < 4; round++) {
    if (!mine()) return false
    const { header: ans } = await traceCall(header, C, I, M, L)
    if (ans['ready']) return mine()
    const list = (k: string): number[] => String(ans[k] ?? '').split(',').filter(Boolean).map(Number)
    for (const id of list('meshes')) {
      if (!mine()) return false
      await sendMesh(id, geometries.get(id)!)
      await breathe()
    }
    for (const id of list('pictures')) {
      if (!mine()) return false
      const { p, w: pw, h: ph } = pictures.get(id)!
      await traceCall({ op: 'rt_picture', picture: id, width: pw, height: ph, srgb: p.texture.colorSpace === SRGBColorSpace }, await pixelsOf(r, p.texture, pw, ph, UnsignedByteType))
      await breathe()
    }
    if (ans['env'] && env) await sendEnv(r, env_, env)
  }
  throw new Error('The scene does not fit on the graphics card.')
}

export interface TraceState {
  samples: number
  shadow: number
  plain: number
  done: boolean
  /** Time the card worked, and the longest it worked in one go, ms. */
  busy: number
  longest: number
}

/** Traces for up to `ms`, within the power mode's limits. */
export async function traceFor(ms: number, samples: number): Promise<TraceState> {
  const { gpuSliceMs, gpuRest } = limits()
  const { header: a } = await traceCall({ op: 'rt_trace', ms, samples, slice: gpuSliceMs, rest: gpuRest })
  return { samples: Number(a['samples']), shadow: Number(a['shadow']), plain: Number(a['plain']), done: !!a['done'], busy: Number(a['busy']), longest: Number(a['longest']) }
}

export interface HalfPicture { w: number; h: number; data: Uint16Array }

/** A picture so far (linear light and coverage), or what the denoiser is told about it. */
export async function readLane(lane: LaneNo, what: 'light' | 'color' | 'normal' | 'clean' = 'light', cover = false): Promise<HalfPicture> {
  const { header, payload } = await traceCall({ op: 'rt_read', lane, what, cover })
  const data = new Uint16Array(payload.byteLength / 2)
  new Uint8Array(data.buffer).set(payload)
  return { w: Number(header['width']), h: Number(header['height']), data }
}

/** A picture as a texture the finishing passes read; `had` is used again when it has the size. */
export function laneTexture(p: HalfPicture, had?: DataTexture | null): DataTexture {
  if (had && had.image.width === p.w && had.image.height === p.h) {
    had.image.data = p.data
    had.needsUpdate = true
    return had
  }
  had?.dispose()
  const t = new DataTexture(p.data, p.w, p.h, RGBAFormat, HalfFloatType)
  t.minFilter = t.magFilter = LinearFilter
  t.needsUpdate = true
  return t
}

export const dropLane = (lane: LaneNo): Promise<unknown> => traceCall({ op: 'rt_drop', lane })

/** Lets go of everything on the card. */
export const freeTracer = (): Promise<unknown> => traceCall({ op: 'rt_free' })
