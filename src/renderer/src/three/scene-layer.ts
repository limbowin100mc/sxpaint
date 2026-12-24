// A 3D layer's scene: objects, lights and the 3D view camera. Units are
// document pixels; the camera is placed so the z = 0 plane lines up exactly
// with the canvas, so an object at doc (x, y) appears at (x, y).

import { getData, loadData, saveData } from './data-store'
import { boneLength, boneLocal, boneOrder, boneParents, poseValues, restMatrix, setLocal, skinGeometry, solveIk, WEIGHT_STRIDE } from './rig'
import { keyedGeometry, restWeights } from './shapekeys'
import { cachedGeometry } from './cloth'
import { SmokeStage, type SmokeStats } from './smoke'
import type { WebGLRenderer } from 'three'
import { currentTime as playheadTime, doc as motionDoc, useMotion } from '../motion/motion'
import { constraintOrder, restOf, solveConstraints } from './constraints'
import {
  AgXToneMapping, CustomToneMapping, Box3, BufferAttribute, BufferGeometry, Color, DirectionalLight, DoubleSide, Euler, Group, HemisphereLight, InstancedBufferAttribute, InstancedMesh, Matrix3, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial,
  NeutralToneMapping, NoToneMapping, Object3D, type OrthographicCamera, PerspectiveCamera, Plane, PlaneGeometry, PointLight, Quaternion, Raycaster, RectAreaLight,
  Scene, ShaderMaterial, ShadowMaterial, Sphere, SpotLight, Vector2, Vector3,
  type Light, type Ray, type Material, type MeshPhysicalMaterial, type Texture, type ToneMapping
} from 'three'
import { editor } from '../engine/editor'
import { newId } from '../engine/geom'
import { renderMode, type Layer, type LayerScene, type ScenePose, type SceneTransform } from '../engine/layer'
import { renameTargets, sampleScene, type SceneAnim } from '../motion/model'
import { geometryKey, objectGeometry } from './build'
import { onManifold } from './manifold'
import { askGraph, graphOnTop, graphSlot, hasModifiers, modifiedGeometry, modifiedKey, type ModifierContext, mapCurve, scaleModifiers } from './modifiers'
import { drawGraph, dropGraphDraw, eachPoint, fewer, mainGeometry, plainCopies, realized, mainPart, partsUnder, type Dressed, type Extra, type GraphDraw } from './geo/copies'
import { GraphRuns, type GeoResult } from './geo/host'
import type { ShowNode } from './geo/eval'
import { readsOf } from './geo/job'
import { getGraph, loadGraphs, saveGraphs } from './geo/store'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { animatedInputs, withObjects } from './geo/refs'
import { HqRender, releaseHq, renderHq, type HqLamp, type HqRig } from './hq'
import { canFollow, PathRender, pathSupported, releasePath, warmPath, whitePanorama, type PathLight, type PathRig } from './pathtrace'
import type { Lens } from './lens'
import { presetByName } from './lighting'
import { displacementAt, glassSize, resolveMaterial, scalesWithSize } from './materials'
import { migrateScene, SCENE_VERSION } from './migrate'
import {
  contextLost, disposeMaterial, fitCraft, fitGlass, fitSubsurface, getEnvironment, getEnvironmentPanorama, getHdri, getRenderer, type HdriMaps, makeMaterial, makePathMaterial, materialKey, type MaterialSpec,
  maxRenderSize, onContext, panoramaIrradiance, pathPictures, preparePathMaterial, retryAfterReset, setAreaShadows, setEnvDiffuse, withPictures
} from './renderer'
import { LiveDraws } from './node-bake'
import { nearestCopy } from './path-native'
import { textureSizeFor } from './texture-fit'
import { ContextLostError, gpuGate, pause } from './slices'
import {
  DEFAULT_LIGHTING, DEFAULT_RENDER, STANDARD_RENDER,
  type BoneData, type ConstraintData, type GroupData, type LightData, type LightingState, type LightKind, type MaterialData, type ModifierData, type ObjectData, type RenderSettings, type SceneData, type Vec3,
  type ViewState, type ViewTransform, type PhysicsData, type PhysicsSettings, type CameraData
} from './types'
import { NO_ROOM, setRoom, type Room } from './near-light'
import { FLOOR_NAME, isStudio, studioNear } from './studio-light'
import { aimView, cameraView, groupPivotTo, groupPointOut, objectPivotTo, pivotShift, viewPlace, viewPose, zoomAbout } from './transform-math'
import { hasTileMaps, loadMeshes, meshGeometry, onMeshTexture, saveMeshes } from './mesh-store'
import { composePaint, finishPaint, hasPaint, onPaintInputs, paintKey, paintPending, releasePaint, viewReduced } from './paint'
import { graphPictures } from './nodes'
import { spreadValues, spreadWeights, type RaiseView } from './displace'
import { RaisedDetail, raisedOver, raycastRaised, type RaisedInfo, type RaisedShape, type RaiseWish } from './relief'
import { loadPictures, onPictureReady, picturesReady, savePictures } from './pictures'
import { gridOf, groupTiles, materialsOf, splitTiles, tileMaterial, type TilePart } from './tiles'

/** Scratch for reading a mesh's world scale before each draw. */
const SSS_SCALE = new Vector3()

const FOV = 28
const DEG = Math.PI / 180

interface MeshEntry {
  mesh: Mesh
  geoKey: string
  matKey: string
  /** What it showed before its material changed, until the new one can be drawn (see LiveDraws). */
  was?: Material | Material[]
  /** The path tracer's material (one per texture tile), made when a path-traced render first needs it. */
  pathMat?: MeshPhysicalMaterial | MeshPhysicalMaterial[]
  /** The size its patterns were drawn at for it, px. Unset without patterns. */
  pathPx?: number
  /** The geometry last cut into its texture tiles for the path tracer or a file, and the pieces. */
  pieces?: { key: string; from: BufferGeometry; parts: TilePart[] }
  /** A skinned object: `mesh.geometry` is `skinGeo`, its built geometry is `base`. */
  base?: BufferGeometry
  skinGeo?: BufferGeometry
  /** Scratch geometry for posed (animated) skinning. */
  poseGeo?: BufferGeometry
  /** Raised detail: the geometry before it was raised (`geoKey` names this one), and the raised shape. */
  plain?: BufferGeometry
  shape?: RaisedShape
  /** What the material leaves to the shape: a coarse version under a slider keeps the last one. */
  relief?: { coarse: RaisedShape['coarse']; paint: number }
  /** Skin weights at the raised points, and what they were made from. */
  weights?: { from: Float32Array; recipe: NonNullable<RaisedShape['recipe']>; spread: Float32Array }
  /** The raised shape last bent in full, and the points it was bent by: drawing a still moment again takes no work. */
  bent?: { shape: RaisedShape; by: Float32Array; geometry: BufferGeometry }
  /** What a geometry graph made besides `mesh`: copies, and pieces of other materials. */
  graph?: GraphDraw
}

/** What a graph's mesh needs of its material is said at the end of its key: colours at its corners, an inside that shows. */
const graphLook = (geoKey: string): { tinted?: true; open?: true } => (geoKey.startsWith('geo|') ? { ...(/\|tinted/.test(geoKey) ? { tinted: true as const } : {}), ...(/\|open/.test(geoKey) ? { open: true as const } : {}) } : {})

/** An object as its material sees it: how far its relief stands out is geometry. */
const plainLook = (o: ObjectData): ObjectData => (o.material?.displacement ? { ...o, material: { ...o.material, displacement: undefined } } : o)

/** A bone in three.js: a node under its parent bone, or under its rig group's inner node. */
interface BoneEntry {
  node: Object3D
  rig: string
  bone: BoneData
  rest: Matrix4
  parentRest?: Matrix4
}

/** A group in three.js: `outer` is placed at the group's position, turned and scaled; `inner` moves the pivot back to the origin. */
interface GroupEntry {
  outer: Group
  inner: Group
}

type UserLight = PointLight | SpotLight | RectAreaLight | DirectionalLight

interface LightEntry {
  kind: LightKind
  light: UserLight
}

/** A light object's power of 1 lights the canvas like the Studio key light. */
const KEY_STRENGTH = 2.3

/** Moves, turns and sizes a node as the 3D tool does: an object's size, or a group's uniform scale in w, h and d. */
export interface NodeTransform {
  position: Vec3
  rotation: Vec3
  size: { w: number; h: number; d: number }
}

export type NodeKind = 'object' | 'group' | 'light'

export interface DocBox {
  x: number
  y: number
  w: number
  h: number
}

/** How long the picture may sit as a quick preview before the high-quality render replaces it, ms. */
const SETTLE_DELAY = 160
/** The same after live pictures: the full one starts from scratch, so not between two moves of the mouse, ms. */
const LIVE_PAUSE = 60
/** Samples of a live picture, and its size as a share of the full one. */
const LIVE_SAMPLES = 8
const LIVE_SIZES = [0.35, 0.5, 0.7, 1]
/** What a live picture may take, ms: larger ones are tried below the first, and it gets smaller above the second. */
const LIVE_GOAL = 110
const LIVE_LIMIT = 140
/**
 * Lights of one's own that cast shadows in the quick view. Each takes one of
 * the 16 pictures a WebGL shader may read; with eight lamps no node material
 * compiled any more, and all of them were baked on the processor. The path
 * tracer shadows every light.
 */
const MOST_SHADOW_LIGHTS = 4

const nextFrame = (): Promise<void> => new Promise((ok) => requestAnimationFrame(() => ok()))
/** Passes for a posed frame (animation, turning icons), where many frames are rendered in a row. */
const POSED_SAMPLES = 32
/** Largest side a path-traced render is traced at; bigger canvases are scaled up from it. */
const PATH_MAX_SIZE = 2048
/**
 * The path-traced drop shadow measures the light really lost, which is less
 * than the high-quality render's darkening at the same setting; this matches them.
 */
const PATH_GROUND = 2.6

/** Still renders in progress; while any runs, layers' live path-traced previews wait. */
let stillBusy = 0
/** Layers whose finished picture someone is waiting for: previews nobody waits for let them go first. */
let awaited = 0
/** The 3D space traces its own pictures: layers nobody waits for hold theirs. */
let held = false
export const holdTracers = (on: boolean): void => {
  held = on
}
/** Whether a render or a picture someone waits for needs the tracers more than a view does. */
export const tracersWanted = (): boolean => stillBusy > 0 || awaited > 0
/** In place of a frame number: the canvas's picture is due, but the 3D space is what shows. */
const WAITS = -1

onContext('lost', () => {
  releasePath()
  releaseHq()
})

/** How long 3D has to be in use before the path tracer's shader is compiled ahead, ms. */
const WARM_AFTER = 6000
let warming = false

/** Compiles the path tracer's shader in the background, once a session: a first render would have to wait for it. */
function warmSoon(): void {
  if (warming) return
  warming = true
  setTimeout(() => requestIdleCallback(() => {
    const r = getRenderer()
    if (r) void warmPath(r).catch(() => {})
  }), WARM_AFTER)
}

/** The passes that show geometry rather than light; see SceneLayer.renderAux. */
export type AuxPass = 'alpha' | 'depth' | 'normal' | 'id' | 'material' | 'shadow' | 'mask' | 'zebra'

/**
 * Scales an ambient-occlusion picture so the most open surfaces are white.
 * What the tracer gives under even white surroundings is proportional to how
 * open a point is, but not 1 for a fully open one; the brightest few percent
 * of the objects stand for "fully open".
 */
function normaliseAo(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d')!
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const d = img.data
  const toLin = new Float32Array(256)
  for (let i = 0; i < 256; i++) {
    const c = i / 255
    toLin[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const hist = new Uint32Array(256)
  let n = 0
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 250) continue
    hist[d[i + 1]]++
    n++
  }
  if (!n) return
  let seen = 0, top = 255
  for (let v = 255; v >= 0; v--) {
    seen += hist[v]
    if (seen >= n * 0.02) {
      top = v
      break
    }
  }
  const scale = 1 / Math.max(1e-4, toLin[top])
  for (let i = 0; i < d.length; i += 4) {
    if (!d[i + 3]) continue
    const lin = Math.min(1, toLin[d[i + 1]] * scale)
    const s = lin <= 0.0031308 ? lin * 12.92 : 1.055 * lin ** (1 / 2.4) - 0.055
    d[i] = d[i + 1] = d[i + 2] = Math.round(s * 255)
  }
  ctx.putImageData(img, 0, 0)
}

/** Clears everything outside `box` (document pixels). */
function clipTo(canvas: HTMLCanvasElement, box: DocBox): void {
  const ctx = canvas.getContext('2d')!
  ctx.save()
  ctx.globalCompositeOperation = 'destination-in'
  ctx.fillStyle = '#000'
  ctx.fillRect(Math.round(box.x), Math.round(box.y), Math.round(box.w), Math.round(box.h))
  ctx.restore()
}

/** Distinct colours for ID passes: hues a golden angle apart, two lightness bands. */
function idColour(i: number): string {
  const hue = (i * 137.508) % 360
  const light = i % 2 ? 42 : 60
  return `hsl(${hue.toFixed(1)}, 78%, ${light}%)`
}

/** Distance from the camera, white near to black far, across the objects' depth. */
/** For shaders of our own: where a copy stands and how it is turned. */
const EACH = `#ifdef USE_INSTANCING
#define SX_EACH instanceMatrix
vec3 sxTurn(mat4 m, vec3 n) { mat3 a = mat3(m); return a * (n / vec3(dot(a[0], a[0]), dot(a[1], a[1]), dot(a[2], a[2]))); }
#define SX_TURN(n) sxTurn(instanceMatrix, n)
#else
#define SX_EACH mat4(1.0)
#define SX_TURN(n) (n)
#endif
`

function depthMaterial(near: number, far: number): ShaderMaterial {
  return new ShaderMaterial({
    side: DoubleSide,
    uniforms: { uNear: { value: near }, uFar: { value: far } },
    vertexShader: EACH + 'varying float vDist; void main() { vec4 v = modelViewMatrix * SX_EACH * vec4(position, 1.0); vDist = length(v.xyz); gl_Position = projectionMatrix * v; }',
    fragmentShader: 'uniform float uNear, uFar; varying float vDist; void main() { float d = 1.0 - clamp((vDist - uNear) / (uFar - uNear), 0.0, 1.0); gl_FragColor = vec4(vec3(d), 1.0); }'
  })
}

/** Surface direction as seen from the camera: x red, y green, toward the viewer blue. */
function normalMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    vertexShader: EACH + 'varying vec3 vN; void main() { vN = normalize(normalMatrix * SX_TURN(normal)); gl_Position = projectionMatrix * modelViewMatrix * SX_EACH * vec4(position, 1.0); }',
    fragmentShader: 'varying vec3 vN; void main() { vec3 n = normalize(vN) * (gl_FrontFacing ? 1.0 : -1.0); gl_FragColor = vec4(n * 0.5 + 0.5, 1.0); }',
    side: DoubleSide
  })
}

/** The stripes of a striped room mirrored in the surface: a bump bends them, a break in smoothness kinks them. */
function zebraMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    vertexShader: EACH + 'varying vec3 vN; varying vec3 vP; void main() { vN = normalMatrix * SX_TURN(normal); vec4 v = modelViewMatrix * SX_EACH * vec4(position, 1.0); vP = v.xyz; gl_Position = projectionMatrix * v; }',
    fragmentShader: `varying vec3 vN; varying vec3 vP;
      vec3 inScene(vec3 d) { return normalize((vec4(d, 0.0) * viewMatrix).xyz); }
      void main() {
        vec3 n = normalize(vN) * (gl_FrontFacing ? 1.0 : -1.0);
        vec3 eye = isOrthographic ? vec3(0.0, 0.0, -1.0) : normalize(vP);
        vec3 r = inScene(reflect(eye, n));
        float s = asin(clamp(r.y, -1.0, 1.0)) * 7.0;
        float w = max(fwidth(s), 1e-4);
        float edge = abs(fract(s) - 0.5) - 0.25;
        float line = smoothstep(-w, w, edge);
        // Too fine to see: grey rather than noise.
        line = mix(line, 0.5, smoothstep(0.35, 0.9, w));
        float form = 0.8 + 0.2 * abs(dot(n, eye));
        gl_FragColor = vec4(vec3(mix(0.05, 0.95, line)) * form, 1.0);
      }`,
    side: DoubleSide
  })
}

/**
 * `m` with the holes that `was` has where a pattern makes it see-through, or
 * `m` itself without any. `soft` keeps half-clear parts half-clear; otherwise
 * they are there or not. Adds what it makes to `made`.
 */
function withHoles(was: Material | Material[], m: Material, made: Material[], soft: boolean): Material | Material[] {
  const cut = (w: Material): Material => {
    const holes = (w as MeshPhysicalMaterial).alphaMap
    if (!holes) return m
    const c = m.clone()
    made.push(c)
    // The far side shows through them.
    c.side = DoubleSide
    if (c instanceof ShaderMaterial) {
      c.uniforms.uHoles = { value: holes }
      c.vertexShader = 'varying vec2 vHole;\n' + c.vertexShader.replace('void main() {', 'void main() { vHole = uv;')
      c.fragmentShader = 'uniform sampler2D uHoles; varying vec2 vHole;\n' + c.fragmentShader.replace('void main() {', 'void main() { if (texture2D(uHoles, vHole).g < 0.5) discard;')
    } else {
      ;(c as MeshBasicMaterial).alphaMap = holes
      c.alphaTest = soft ? w.alphaTest : 0.5
      c.transparent = soft
    }
    return c
  }
  if (!Array.isArray(was)) return cut(was)
  return was.some((w) => (w as MeshPhysicalMaterial).alphaMap) ? was.map(cut) : m
}

/** Whether a node and every parent above it are shown. */
function shownInTree(node: Object3D): boolean {
  for (let n: Object3D | null = node; n; n = n.parent) if (!n.visible) return false
  return true
}

function cleanRender(r: Partial<RenderSettings> | undefined, base: RenderSettings): RenderSettings {
  const n = (v: unknown, lo: number, hi: number, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d)
  const quality = r?.quality === 'high' || r?.quality === 'standard' || r?.quality === 'path' ? r.quality : base.quality
  return {
    quality,
    // A path-traced render takes many more samples than the high-quality passes.
    samples: Math.round(n(r?.samples, 8, quality === 'path' ? 4096 : 256, base.samples)),
    ...(r?.bounces !== undefined || base.bounces !== undefined ? { bounces: Math.round(n(r?.bounces, 1, 16, base.bounces ?? 6)) } : {}),
    ...(r?.denoise !== undefined || base.denoise !== undefined ? { denoise: typeof r?.denoise === 'boolean' ? r.denoise : base.denoise !== false } : {}),
    contact: n(r?.contact, 0, 1, base.contact),
    softness: n(r?.softness, 0, 30, base.softness),
    shadow: n(r?.shadow, 0, 1, base.shadow),
    bloom: n(r?.bloom, 0, 3, base.bloom),
    bloomRadius: n(r?.bloomRadius, 0, 1, base.bloomRadius),
    view: r?.view === 'neutral' || r?.view === 'agx' || r?.view === 'agx-contrast' || r?.view === 'standard' ? r.view : base.view,
    exposure: n(r?.exposure, -4, 4, base.exposure)
  }
}

const TONE_MAPPING: Record<ViewTransform, ToneMapping> = { neutral: NeutralToneMapping, agx: AgXToneMapping, 'agx-contrast': CustomToneMapping, standard: NoToneMapping }

function copyBone(b: BoneData): BoneData {
  return {
    ...b,
    head: { ...b.head },
    tail: { ...b.tail },
    ...(b.pose ? { pose: { ...b.pose, ...(b.pose.rotation ? { rotation: { ...b.pose.rotation } } : {}), ...(b.pose.position ? { position: { ...b.pose.position } } : {}) } } : {}),
    ...(b.ik ? { ik: { ...b.ik } } : {})
  }
}

function copyGroup(g: GroupData): GroupData {
  return {
    ...g,
    position: { ...g.position },
    pivot: { ...g.pivot },
    rotation: { ...g.rotation },
    ...(g.bones ? { bones: g.bones.map(copyBone) } : {}),
    ...(g.physics ? { physics: JSON.parse(JSON.stringify(g.physics)) as PhysicsData } : {}),
    ...(g.character ? { character: structuredClone(g.character) } : {}),
    ...(g.build ? { build: structuredClone(g.build) } : {})
  }
}

function copyLight(l: LightData): LightData {
  return { ...l, position: { ...l.position }, target: { ...l.target } }
}

/** Every field of a view, so a camera's view can be replaced in place. */
const VIEW_KEYS = ['yaw', 'pitch', 'zoom', 'panX', 'panY', 'panZ', 'lens', 'roll'] as const

/** Clamps a view and leaves out values at their defaults, so a reset view saves as it always did. */
function cleanView(view: ViewState): ViewState {
  const n = (x: unknown): number | undefined => (typeof x === 'number' && Number.isFinite(x) ? x : undefined)
  const v: ViewState = { yaw: n(view.yaw) ?? 0, pitch: Math.max(-85, Math.min(85, n(view.pitch) ?? 0)) }
  const zoom = n(view.zoom), lens = n(view.lens)
  if (zoom !== undefined && zoom !== 1) v.zoom = Math.max(0.05, Math.min(20, zoom))
  if (lens !== undefined) v.lens = Math.max(8, Math.min(2000, lens))
  for (const k of ['panX', 'panY', 'panZ', 'roll'] as const) {
    const x = n(view[k])
    if (x) v[k] = x
  }
  return v
}

function copyCamera(c: CameraData): CameraData {
  return { ...cleanView(c), id: c.id, name: typeof c.name === 'string' && c.name ? c.name : 'Camera', number: Math.max(1, Math.round(c.number) || 1) }
}

/** Fills in a light's fields that a file or a caller left out. */
export function cleanLight(l: Partial<LightData> & { id: string; kind: LightKind }): LightData {
  const n = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  return {
    id: l.id,
    name: l.name ?? 'Light',
    kind: l.kind,
    position: { x: n(l.position?.x, 0), y: n(l.position?.y, 0), z: n(l.position?.z, 600) },
    target: { x: n(l.target?.x, 0), y: n(l.target?.y, 0), z: n(l.target?.z, 0) },
    color: l.color ?? '#ffffff',
    power: Math.max(0, n(l.power, 1)),
    radius: Math.max(0, n(l.radius, l.kind === 'sun' ? 2 : 20)),
    width: Math.max(1, n(l.width, 300)),
    height: Math.max(1, n(l.height, 300)),
    angle: Math.max(1, Math.min(179, n(l.angle, 45))),
    blend: Math.max(0, Math.min(1, n(l.blend, 0.3))),
    shadows: l.shadows !== false,
    ...(l.visible === false ? { visible: false } : {})
  }
}

function copyObject(o: ObjectData): ObjectData {
  return {
    ...o,
    position: { ...o.position },
    rotation: { ...o.rotation },
    size: { ...o.size },
    points: o.points?.map((p) => ({ ...p })),
    holes: o.holes?.map((hole) => hole.map((p) => ({ ...p }))),
    gradient: o.gradient && { ...o.gradient, stops: o.gradient.stops.map((s) => ({ ...s })) },
    profile: o.profile?.map((p) => ({ ...p })),
    path: o.path?.map((p) => ({ ...p })),
    origin: o.origin && { ...o.origin },
    pivot: o.pivot && { ...o.pivot },
    deform: o.deform && { ...o.deform },
    multires: o.multires && { ...o.multires },
    loft: o.loft && (JSON.parse(JSON.stringify(o.loft)) as NonNullable<ObjectData['loft']>),
    pattern: o.pattern && { ...o.pattern },
    surface: o.surface && { ...o.surface },
    modifiers: o.modifiers && copyModifiers(o.modifiers),
    curve: o.curve && { ...o.curve, points: o.curve.points.map((p) => ({ ...p, in: p.in && { ...p.in }, out: p.out && { ...p.out } })) },
    material: o.material && copyMaterial(o.material),
    paint: o.paint && { ...o.paint, layers: o.paint.layers.map((l) => ({ ...l, mask: l.mask && { ...l.mask } })) },
    physics: o.physics && (JSON.parse(JSON.stringify(o.physics)) as PhysicsData),
    smoke: o.smoke && { ...o.smoke, domain: { ...o.smoke.domain }, wind: [...o.smoke.wind], push: [...o.smoke.push] }
  }
}

function copyMaterial(m: MaterialData): MaterialData {
  const out: MaterialData = { ...m, textures: m.textures?.map((t) => ({ ...t, colors: t.colors?.map((c) => ({ ...c })) })) }
  if (m.nodes) out.nodes = JSON.parse(JSON.stringify(m.nodes)) as NonNullable<MaterialData['nodes']>
  if (m.displacement) out.displacement = { ...m.displacement }
  if (!out.textures) delete out.textures
  return out
}

function copyModifiers(list: ModifierData[]): ModifierData[] {
  return list.map((m) => ({
    ...m,
    offset: m.offset && { ...m.offset },
    center: m.center && { ...m.center },
    path: m.path?.map((p) => ({ ...p })),
    axes: m.axes && [...m.axes]
  }))
}

export class SceneLayer implements LayerScene {
  layer: Layer
  width: number
  height: number
  objects: ObjectData[] = []
  groups: GroupData[] = []
  lights: LightData[] = []
  lighting: LightingState = { ...DEFAULT_LIGHTING }
  /** The layer's own view: the default camera, saved as the file's `view`. */
  ownView: ViewState = { yaw: 0, pitch: 0 }
  /** Camera objects, and the one the layer renders through (undefined: its own view). */
  cameras: CameraData[] = []
  activeCamera: string | undefined
  /** A posed (animated) render's camera, while it draws. */
  private posedView: ViewState | null = null
  /** The next shot number a new camera gets. */
  private nextShot = 1
  /** A scene made from scratch renders in high quality; one loaded from an older file keeps the render it was made with. */
  renderSettings: RenderSettings = { ...DEFAULT_RENDER }
  /** Gravity, force fields and the bake range of physics simulations. */
  physics: PhysicsSettings | undefined

  private scene = new Scene()
  private root = new Group()
  private camera = new PerspectiveCamera(FOV, 1, 1, 10)
  private hemi = new HemisphereLight()
  private key = new DirectionalLight()
  private fill = new DirectionalLight()
  /** From behind, to outline the edge. Off in the original presets. */
  private rim = new DirectionalLight(0xffffff, 0)
  /** Used only by the high-quality render, to measure contact shading. */
  private dome = new DirectionalLight(0xffffff, 0)
  /** Used only by the high-quality render: the contact shading on the canvas, from a narrow cone. */
  private contact = new DirectionalLight(0xffffff, 0)
  /**
   * Casts the drop shadows only (intensity 0 adds no light). Kept high and in
   * front so shadows stay short and grounded, like Paint 3D, even when the
   * key light is low (sunset, noir).
   */
  private shadowLight = new DirectionalLight(0xffffff, 0)
  private shadowPlane: Mesh<PlaneGeometry, ShadowMaterial>
  private meshes = new Map<string, MeshEntry>()
  private boneNodes = new Map<string, BoneEntry>()
  private groupNodes = new Map<string, GroupEntry>()
  /** Each object's and group's parent group, after dropping parents that are missing or would make a loop. */
  private parents = new Map<string, string>()
  /** Light objects live outside `root`, so they stay put when a pose turns the objects. */
  private lamps = new Group()
  private lightNodes = new Map<string, LightEntry>()
  /** Dark spot lights that cast the area lights' shadows in the quick view, one per visible area light, in their order. */
  private areaShadows = new Group()
  /** Smoke and fire coming off objects (smoke.ts). */
  private smoke = new SmokeStage()
  /** The time a posed render shows (smoke follows it); otherwise the playhead. */
  private smokeTime: number | null = null
  private posing = false
  private areaProxies: SpotLight[] = []
  private boxCache = new Map<string, { key: string; box: DocBox }>()
  private frame = 0
  private disposed = false
  /** Problems with modifier steps that were left out, by object. */
  private issues = new Map<string, string[]>()
  private stopManifold: () => void = () => {}
  private stopTextures: () => void = () => {}
  private stopPaint: () => void = () => {}
  private stopCards: () => void = () => {}
  /** What modifiers see of the scene. */
  private readonly modCtx: ModifierContext = {
    getObject: (id) => this.getObject(id),
    operandObjects: (id) => {
      const o = this.getObject(id)
      if (o) return [o]
      if (!this.getGroup(id)) return []
      return this.descendants(id).map((d) => this.getObject(d)).filter((x): x is ObjectData => !!x)
    },
    trueFrame: (id) => {
      const o = this.getObject(id)
      if (!o) return new Matrix4()
      const local = new Matrix4().compose(
        this.meshOrigin(o),
        new Quaternion().setFromEuler(new Euler(o.rotation.x, o.rotation.y, o.rotation.z, 'XYZ')),
        new Vector3(1, 1, 1)
      )
      return this.parentFrame(id).multiply(local)
    },
    graphs: {
      ask: (slot, want) => this.graphs.ask(slot, want),
      now: () => ({ time: this.graphTime ?? playheadTime(), fps: motionDoc().fps }),
      inputs: (_, m) => animatedInputs(m, this.graphAnim?.[m.id]),
      show: (o, m) => (this.graphShow?.object === o.id && this.graphShow.modifier === m.id ? this.graphShow.show : undefined)
    }
  }

  // ── Geometry graphs ─────────────────────────────────────────────────────

  private graphs = new GraphRuns(() => {
    if (this.disposed) return
    this.syncMeshes()
    this.requestRender()
  })
  /** Whether a graph of the object goes by the clock. */
  private graphMoves(o: ObjectData): boolean {
    return !!o.modifiers?.some((m) => {
      const g = m.kind === 'nodes' && m.enabled !== false ? getGraph(m.graph) : undefined
      return !!g && readsOf(g, m.inputs ?? {}).time
    })
  }
  /** The moment and the keyframed inputs the last posed picture was made with; graphs keep them until the next one. */
  private graphTime: number | null = null
  private graphAnim: NonNullable<SceneAnim['graphs']> | null = null
  /** Brings the graphs to a moment of the timeline. While it runs they follow as fast as they are worked out; for a file, each picture waits for its own. */
  private poseGraphs(anim: SceneAnim | null | undefined, whole: boolean): void {
    const timed = this.objects.some((o) => this.graphMoves(o)), time = timed ? anim?.time ?? null : null, graphs = anim?.graphs ?? null
    if (time === this.graphTime && JSON.stringify(graphs) === JSON.stringify(this.graphAnim)) return
    this.graphTime = time
    this.graphAnim = graphs
    this.syncMeshes()
    if (whole) this.finishShapes()
  }
  private graphShow: { object: string; modifier: string; show: ShowNode } | null = null

  /** Shows one node's result in place of a graph's (the node editor's preview), or the graph's own again. */
  showNode(object: string, modifier: string, show: ShowNode | null): void {
    this.graphShow = show && { object, modifier, show }
    this.syncMeshes()
    this.requestRender()
  }

  /** The last answer of an object's graph, for the editor and the AI, and whether a newer one is on its way. */
  graphState(id: string, modifier?: string): { result: GeoResult | null; pending: boolean } | null {
    const o = this.getObject(id), m = o?.modifiers?.find((x) => x.kind === 'nodes' && (!modifier || x.id === modifier))
    return o && m ? this.graphs.shown(graphSlot(o, m)) ?? this.graphs.shown(`${graphSlot(o, m)}/plain`) : null
  }

  /** Whether an object's graph uses the object's own shape or size. */
  graphReadsSelf(id: string, modifier: string): boolean {
    const m = this.getObject(id)?.modifiers?.find((x) => x.id === modifier), g = getGraph(m?.graph)
    return !!g && readsOf(g, m!.inputs ?? {}).self
  }

  /** Every mesh with a material of its own, for what has to be ready before it is drawn. */
  private dressedMeshes(): { mesh: Mesh; was?: Material | Material[] }[] {
    return [...this.meshes.values()].flatMap((e) => [e, ...(e.graph?.extras ?? []).filter((x) => x.own).map((x) => ({ mesh: x.mesh }))])
  }
  /** The layer canvas holds a quick preview and a high-quality render is due. */
  private stale = false
  private settleTimer: number | null = null
  /** Camera dolly while rendering an animated pose (1 = the canvas-aligned view). */
  private zoom = 1
  /** Version of the data this scene was opened from; a newer file keeps its number when saved. */
  private loadedVersion = SCENE_VERSION

  constructor(layer: Layer, data?: SceneData) {
    this.layer = layer
    this.width = layer.width
    this.height = layer.height
    this.scene.onBeforeRender = () => setRoom(this.room())
    this.scene.onAfterRender = () => setRoom(NO_ROOM)
    this.scene.add(this.root, this.hemi, this.key, this.key.target, this.fill, this.fill.target, this.shadowLight, this.shadowLight.target)
    // The area lights' shadow stand-ins go last, so they are the last spot shadows (see renderer.ts setAreaShadows).
    this.scene.add(this.rim, this.rim.target, this.dome, this.dome.target, this.contact, this.contact.target, this.lamps, this.areaShadows)
    for (const light of [this.key, this.dome, this.contact]) {
      const size = light === this.key ? 2048 : 1024
      light.shadow.mapSize.set(size, size)
      light.shadow.bias = -0.0004
      light.shadow.normalBias = 1.6
    }
    this.shadowPlane = new Mesh(new PlaneGeometry(1, 1), new ShadowMaterial({ opacity: 0.22 }))
    this.shadowPlane.receiveShadow = true
    this.scene.add(this.shadowPlane)
    this.shadowLight.shadow.mapSize.set(2048, 2048)
    this.shadowLight.shadow.bias = -0.0005
    this.shadowLight.shadow.normalBias = 1.5
    if (data) this.applyData(data)
    this.syncAll()
    this.requestRender()
    // Booleans and arrays wait for the geometry library: rebuild once it is here.
    this.stopManifold = onManifold(() => {
      if (this.disposed || !this.objects.some(hasModifiers)) return
      this.syncAll()
      this.requestRender()
    })
    // A model's picture decodes after its first draw: draw again (and trace again) once it is in.
    this.stopTextures = onMeshTexture(() => {
      if (!this.disposed && this.objects.some((o) => o.shape === 'mesh')) this.render()
    })
    // A card's picture decodes after a file opens: remake its material once it is in.
    this.stopCards = onPictureReady(() => {
      if (this.disposed || !this.objects.some((o) => o.card)) return
      this.syncMeshes()
      this.requestRender()
    })
    // Painted pictures decode after a file opens: composite again once they are in.
    this.stopPaint = onPaintInputs(() => {
      if (this.disposed || !this.objects.some(hasPaint)) return
      this.syncMeshes()
      this.requestRender()
    })
  }

  /** Modifier steps of the object that were left out, and why. */
  modifierIssues(id: string): string[] {
    // Raised detail comes after the modifiers, so what one object lends another is its plain shape.
    const plain = (this.getObject(id)?.modifiers ?? []).filter((m) => m.kind === 'boolean' && m.enabled !== false && m.object)
      .flatMap((m) => this.modCtx.operandObjects(m.object!)).filter((o) => o.id !== id && o.material?.displacement?.amount)
      .map((o) => `Boolean uses ${o.name} without its raised detail.`)
    return [...(this.issues.get(id) ?? []), ...(this.meshes.get(id)?.graph?.issues ?? []), ...new Set(plain), ...this.raised.issues(id)]
  }

  /** Where an object's modifiers work: its groups, position and turn, without its size (pixels, three.js axes). */
  trueFrame(id: string): Matrix4 {
    return this.modCtx.trueFrame(id)
  }

  /** A node's frame in the scene: an object's mesh (size included), a group's children's coordinates. */
  nodeMatrix(id: string): Matrix4 | null {
    return this.worldMatrix(id)
  }

  /** The frame a node's own position and turn are measured in: its group's, or the scene's. */
  parentMatrix(id: string): Matrix4 {
    return this.parentFrame(id)
  }

  /**
   * The position (doc pixels) and turn (a quaternion, in its group's frame)
   * that would put a node at `world`, given as nodeMatrix gives it. Nothing changes.
   */
  poseFor(id: string, world: Matrix4): { position: Vec3; quaternion: Quaternion } | null {
    const m = this.parentFrame(id).invert().multiply(world)
    const g = this.getGroup(id)
    if (g) {
      const pivot = this.docToWorld(g.pivot.x, g.pivot.y, g.pivot.z)
      m.multiply(new Matrix4().makeTranslation(pivot.x, pivot.y, pivot.z))
    } else if (!this.getObject(id)) return null
    const pos = new Vector3(), q = new Quaternion(), sc = new Vector3()
    m.decompose(pos, q, sc)
    const pivot = this.getObject(id)?.pivot
    if (pivot) {
      const e = new Euler().setFromQuaternion(q, 'XYZ')
      pos.sub(pivotShift(pivot, { x: e.x, y: e.y, z: e.z }))
    }
    return { position: this.worldToDocPoint(pos), quaternion: q }
  }

  /** Puts an object or group at a frame given in the scene (as nodeMatrix gives it), whatever group it is in. */
  placeNode(id: string, world: Matrix4): void {
    this.setLocalMatrix(id, this.parentFrame(id).invert().multiply(world))
    this.syncMeshes()
    this.requestRender()
  }

  /** What a node shows, in its own frame: an object's box (its size), or a group's contents in its children's coordinates. */
  contentBox(id: string): Box3 | null {
    const o = this.getObject(id)
    if (o) return new Box3(new Vector3(-o.size.w / 2, -o.size.h / 2, -o.size.d / 2), new Vector3(o.size.w / 2, o.size.h / 2, o.size.d / 2))
    if (!this.getGroup(id)) return null
    const frame = this.worldMatrix(id)
    if (!frame) return null
    const inv = frame.invert()
    const box = new Box3()
    for (const d of this.descendants(id)) {
      const mesh = this.meshes.get(d)?.mesh
      if (!mesh) continue
      mesh.geometry.computeBoundingBox()
      const b = mesh.geometry.boundingBox!.clone().applyMatrix4(inv.clone().multiply(mesh.matrixWorld))
      box.union(b)
    }
    return box.isEmpty() ? null : box
  }

  // ── Camera & coordinates ────────────────────────────────────────────────

  /** The view the camera shows: a posed render's, the active camera's, or the layer's own. Setting it changes the active one. */
  get view(): ViewState {
    if (this.posedView) return this.posedView
    const c = this.activeCameraData()
    return c ? cameraView(c) : this.ownView
  }

  set view(v: ViewState) {
    const c = this.activeCameraData()
    if (!c) {
      this.ownView = v
      return
    }
    for (const k of VIEW_KEYS) delete (c as Partial<CameraData>)[k]
    Object.assign(c, v)
  }

  /** Vertical field of view, degrees: the lens on 24 mm tall film, or the original 28 degrees. */
  get fov(): number {
    const lens = this.view.lens
    return lens ? (2 * Math.atan(12 / lens)) / DEG : FOV
  }

  /** Camera distance at which the z = 0 plane fills the canvas exactly. */
  get distance(): number {
    return this.height / 2 / Math.tan((this.fov * DEG) / 2)
  }

  /** The camera distance of the default lens: the yardstick for light power and shadow range, so neither changes with the lens. */
  get baseDistance(): number {
    return this.height / 2 / Math.tan((FOV * DEG) / 2)
  }

  private updateCamera(): void {
    const d = this.distance
    const v = this.view
    const yaw = v.yaw * DEG, pitch = Math.max(-85, Math.min(85, v.pitch)) * DEG
    const cam = this.camera
    const r = d / Math.max(0.05, this.zoom * (v.zoom ?? 1))
    const target = new Vector3(v.panX ?? 0, -(v.panY ?? 0), v.panZ ?? 0)
    cam.fov = this.fov
    cam.aspect = this.width / this.height
    cam.near = Math.max(1, r * 0.02)
    cam.far = Math.max(d, r) * 8
    cam.position.set(r * Math.sin(yaw) * Math.cos(pitch), r * Math.sin(pitch), r * Math.cos(yaw) * Math.cos(pitch)).add(target)
    cam.up.set(0, 1, 0)
    cam.lookAt(target)
    // Positive roll turns the picture clockwise.
    if (v.roll) cam.rotateZ(v.roll * DEG)
    cam.updateProjectionMatrix()
    cam.updateMatrixWorld(true)
  }

  /**
   * Where an object's mesh origin goes, world pixels in its group's frame: its centre,
   * moved so it turns (and scales by `k`) about its pivot. Posed renders pass their values.
   */
  meshOrigin(o: ObjectData, position: Vec3 = o.position, rotation: Vec3 = o.rotation, k = 1): Vector3 {
    return this.docToWorld(position.x, position.y, position.z).add(pivotShift(o.pivot, rotation, k))
  }

  /** The inverse of docToWorld. */
  worldToDocPoint(v: Vector3): Vec3 {
    return { x: v.x + this.width / 2, y: this.height / 2 - v.y, z: v.z }
  }

  docToWorld(x: number, y: number, z = 0): Vector3 {
    return new Vector3(x - this.width / 2, this.height / 2 - y, z)
  }

  /** How many world pixels one doc pixel covers at depth z (flat view). */
  depthFactor(z: number): number {
    const d = this.distance
    return (d - z) / d
  }

  private ndcToDoc(v: Vector3): { x: number; y: number } {
    return { x: ((v.x + 1) / 2) * this.width, y: ((1 - v.y) / 2) * this.height }
  }

  // ── Data ────────────────────────────────────────────────────────────────

  private applyData(data: SceneData): void {
    this.loadedVersion = data.version
    loadMeshes(data.meshes)
    loadPictures(data.pictures)
    loadData(data.data)
    loadGraphs(data.graphs)
    this.objects = (data.objects ?? []).map(copyObject)
    this.groups = (data.groups ?? []).filter((g) => g.id && g.position && g.pivot && g.rotation).map((g) => copyGroup({ ...g, scale: g.scale > 0 ? g.scale : 1 }))
    this.lights = (data.lights ?? []).filter((l) => l.id && l.kind).map((l) => cleanLight(l))
    this.lighting = { ...DEFAULT_LIGHTING, ...(data.lighting ?? {}) }
    this.ownView = { ...(data.view ?? {}), yaw: data.view?.yaw ?? 0, pitch: data.view?.pitch ?? 0 }
    this.cameras = (Array.isArray(data.cameras) ? data.cameras : []).filter((c) => c && typeof c.id === 'string').map(copyCamera)
    this.activeCamera = this.cameras.some((c) => c.id === data.activeCamera) ? data.activeCamera : undefined
    this.nextShot = Math.max(1, ...this.cameras.map((c) => c.number + 1))
    this.renderSettings = cleanRender(data.render, STANDARD_RENDER)
    this.physics = data.physics && typeof data.physics === 'object' ? (JSON.parse(JSON.stringify(data.physics)) as PhysicsSettings) : undefined
    for (const o of this.objects) this.fillSizeRef(o)
  }

  serialize(): SceneData {
    return {
      version: Math.max(SCENE_VERSION, this.loadedVersion),
      objects: this.objects.map(copyObject),
      ...(this.groups.length ? { groups: this.groups.map(copyGroup) } : {}),
      ...(this.lights.length ? { lights: this.lights.map(copyLight) } : {}),
      lighting: { ...this.lighting, ...(this.lighting.hdri ? { hdri: { ...this.lighting.hdri } } : {}) },
      view: { ...this.ownView },
      ...(this.cameras.length ? { cameras: this.cameras.map(copyCamera) } : {}),
      ...(this.activeCamera ? { activeCamera: this.activeCamera } : {}),
      render: { ...this.renderSettings },
      ...(this.physics ? { physics: JSON.parse(JSON.stringify(this.physics)) as PhysicsSettings } : {}),
      ...(this.objects.some((o) => o.mesh) ? { meshes: saveMeshes(new Set(this.objects.flatMap((o) => [o.mesh, o.multires?.cage, ...(o.shapeKeys ?? []).map((k) => k.mesh)].filter((m): m is string => !!m)))) } : {}),
      ...(this.objects.some((o) => o.modifiers?.some((m) => m.graph)) ? { graphs: saveGraphs(new Set(this.objects.flatMap((o) => (o.modifiers ?? []).flatMap((m) => (m.graph ? [m.graph] : []))))) } : {}),
      ...(this.objects.some((o) => o.skin || o.pointCache) ? { data: saveData(this.objects.flatMap((o) => [...(o.skin ? [o.skin.weights] : []), ...(o.pointCache ? [o.pointCache.data] : [])])) } : {}),
      ...(this.objects.some((o) => o.paint || o.card || (o.material?.nodes && graphPictures(o.material.nodes).length))
        ? { pictures: savePictures(new Set(this.objects.flatMap((o) => [...(o.paint?.layers.flatMap((l) => (l.paint ? [l.paint] : [])) ?? []), ...(o.card ? [o.card] : []), ...(o.material?.nodes ? graphPictures(o.material.nodes) : [])]))) }
        : {})
    }
  }

  /** Undo snapshot: objects, groups, lights, lighting, render settings and camera objects, but not the layer's own 3D view. */
  snapshot(): string {
    return JSON.stringify({
      objects: this.objects, groups: this.groups, lights: this.lights, lighting: this.lighting, render: this.renderSettings, physics: this.physics,
      cameras: this.cameras, activeCamera: this.activeCamera ?? null
    })
  }

  load(snapshot: string): void {
    const s = JSON.parse(snapshot) as Pick<SceneData, 'objects' | 'groups' | 'lights' | 'lighting' | 'render' | 'physics' | 'cameras'> & { activeCamera?: string | null }
    this.physics = s.physics
    // Snapshots from before camera objects leave the cameras as they are.
    if (Array.isArray(s.cameras)) {
      this.cameras = s.cameras.map(copyCamera)
      this.activeCamera = s.activeCamera && this.cameras.some((c) => c.id === s.activeCamera) ? s.activeCamera : undefined
      this.nextShot = Math.max(this.nextShot, ...this.cameras.map((c) => c.number + 1))
      this.boxCache.clear()
    }
    this.objects = s.objects.map(copyObject)
    this.groups = (s.groups ?? []).map(copyGroup)
    this.lights = (s.lights ?? []).map(copyLight)
    this.lighting = { ...DEFAULT_LIGHTING, ...s.lighting }
    if (s.render) this.renderSettings = cleanRender(s.render, this.renderSettings)
    this.syncAll()
    this.render()
  }

  clone(target: Layer): SceneLayer {
    const data = this.serialize()
    const ids = new Map<string, string>()
    for (const o of data.objects) ids.set(o.id, newId('obj'))
    for (const g of data.groups ?? []) {
      ids.set(g.id, newId('grp'))
      for (const b of g.bones ?? []) ids.set(b.id, newId('bone'))
    }
    const parent = (p?: string): string | undefined => (p ? ids.get(p) : undefined)
    const same = (id: string): string => ids.get(id) ?? id
    const renamed = (id: string): string => ids.set(id, newId('mod')).get(id)!
    const constraints = (list?: ConstraintData[]): Partial<ObjectData> =>
      list ? { constraints: list.map((c) => ({ ...c, id: newId('con'), ...(c.target ? { target: same(c.target) } : {}) })) } : {}
    data.objects = data.objects.map((o) => ({
      ...o,
      id: ids.get(o.id)!,
      parent: parent(o.parent),
      ...(o.modifiers ? { modifiers: o.modifiers.map((m) => ({ ...withObjects(m, same), id: renamed(m.id), ...(m.object ? { object: ids.get(m.object) ?? m.object } : {}) })) } : {}),
      ...constraints(o.constraints),
      ...(o.skin ? { skin: { ...o.skin, rig: same(o.skin.rig), bones: o.skin.bones.map(same) } } : {})
    }))
    data.groups = data.groups?.map((g) => ({
      ...g,
      id: ids.get(g.id)!,
      parent: parent(g.parent),
      ...(constraints(g.constraints) as Partial<GroupData>),
      ...(g.bones
        ? {
            bones: g.bones.map((b) => ({
              ...b,
              id: same(b.id),
              parent: b.parent ? same(b.parent) : undefined,
              ...(b.ik ? { ik: { ...b.ik, target: same(b.ik.target), ...(b.ik.pole ? { pole: same(b.ik.pole) } : {}) } } : {})
            }))
          }
        : {}),
      ...(g.character ? { character: { ...g.character, bones: g.character.bones.map((b) => ({ ...b, id: same(b.id) })), ...(g.character.body ? { body: g.character.body.map(same) } : {}) } } : {})
    }))
    data.lights = data.lights?.map((l) => ({ ...l, id: newId('light') }))
    if (data.cameras) {
      const cams = new Map(data.cameras.map((c) => [c.id, newId('cam')]))
      data.cameras = data.cameras.map((c) => ({ ...c, id: cams.get(c.id)! }))
      if (data.activeCamera) data.activeCamera = cams.get(data.activeCamera)
    }
    // What was keyframed moves the copies.
    if (target.motion) renameTargets(target.motion, ids)
    return new SceneLayer(target, data)
  }

  transformed(t: SceneTransform): SceneLayer {
    const data = this.serialize()
    const turn = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), -t.turn)
    const ks = Math.sqrt(Math.abs(t.scaleX * t.scaleY))
    data.objects = data.objects.map((o) => {
      const p = t.map(o.position.x, o.position.y)
      let { x: rx, y: ry, z: rz } = o.rotation
      // A mirror conjugates the rotation: M·R·M flips the signs of two angles.
      if (t.mirrorX) [ry, rz] = [-ry, -rz]
      if (t.mirrorY) [rx, rz] = [-rx, -rz]
      const q = new Quaternion().setFromEuler(new Euler(rx, ry, rz))
      const e = new Euler().setFromQuaternion(turn.clone().multiply(q))
      const resized = (pt: { x: number; y: number }): { x: number; y: number } => ({
        x: pt.x * t.scaleX * (t.mirrorX ? -1 : 1),
        y: pt.y * t.scaleY * (t.mirrorY ? -1 : 1)
      })
      return {
        ...o,
        position: { x: p.x, y: p.y, z: o.position.z * ks },
        rotation: { x: e.x, y: e.y, z: e.z },
        size: { w: o.size.w * t.scaleX, h: o.size.h * t.scaleY, d: o.size.d * ks },
        points: o.points?.map(resized),
        holes: o.holes?.map((hole) => hole.map(resized)),
        path: o.path?.map((pt) => ({ ...resized(pt), z: pt.z * ks })),
        ...(o.origin ? { origin: { ...resized(o.origin), z: o.origin.z * ks } } : {}),
        ...(o.pivot ? { pivot: { ...resized(o.pivot), z: o.pivot.z * ks } } : {}),
        profile: o.profile?.map((pt) => ({ x: pt.x * Math.abs(t.scaleX), y: pt.y * Math.abs(t.scaleY) })),
        ...(o.round !== undefined ? { round: o.round * ks } : {}),
        ...(o.bevel !== undefined ? { bevel: o.bevel * ks } : {}),
        ...(o.sectionWidth !== undefined ? { sectionWidth: o.sectionWidth * ks } : {}),
        ...(o.sectionHeight !== undefined ? { sectionHeight: o.sectionHeight * ks } : {}),
        ...(o.modifiers ? { modifiers: scaleModifiers(o.modifiers, ks) } : {}),
        ...(o.curve ? { curve: mapCurve(o.curve, ks) } : {})
      }
    })
    data.groups = data.groups?.map((g) => {
      const p = t.map(g.position.x, g.position.y)
      const q0 = t.map(g.pivot.x, g.pivot.y)
      let { x: rx, y: ry, z: rz } = g.rotation
      if (t.mirrorX) [ry, rz] = [-ry, -rz]
      if (t.mirrorY) [rx, rz] = [-rx, -rz]
      // The group turns about its pivot; turning the canvas turns the children themselves, so the group keeps its own turn.
      const at = (v: Vec3): Vec3 => ({ ...t.map(v.x, v.y), z: v.z * ks })
      return {
        ...g,
        position: { x: p.x, y: p.y, z: g.position.z * ks },
        pivot: { x: q0.x, y: q0.y, z: g.pivot.z * ks },
        rotation: { x: rx, y: ry, z: rz },
        ...(g.bones ? { bones: g.bones.map((b) => ({ ...b, head: at(b.head), tail: at(b.tail) })) } : {}),
        ...(g.character
          ? {
              character: {
                ...g.character,
                bones: g.character.bones.map((b) => ({ ...b, head: at(b.head), tail: at(b.tail) })),
                ground: at(g.character.ground),
                ...(g.character.head ? { head: { ...g.character.head, at: at(g.character.head.at), cm: g.character.head.cm * ks } } : {})
              }
            }
          : {})
      }
    })
    data.lights = data.lights?.map((l) => {
      const p = t.map(l.position.x, l.position.y)
      const q0 = t.map(l.target.x, l.target.y)
      return {
        ...l,
        position: { x: p.x, y: p.y, z: l.position.z * ks },
        target: { x: q0.x, y: q0.y, z: l.target.z * ks },
        width: l.width * Math.abs(t.scaleX),
        height: l.height * Math.abs(t.scaleY),
        radius: l.kind === 'sun' ? l.radius : l.radius * ks
      }
    })
    return new SceneLayer(this.layer, data)
  }

  // ── Nodes: objects, groups and lights ────────────────────────────────────

  getGroup(id: string): GroupData | undefined {
    return this.groups.find((g) => g.id === id)
  }

  getLight(id: string): LightData | undefined {
    return this.lights.find((l) => l.id === id)
  }

  nodeKind(id: string): NodeKind | null {
    if (this.getObject(id)) return 'object'
    if (this.getGroup(id)) return 'group'
    if (this.getLight(id)) return 'light'
    return null
  }

  /** Any object, group or light. */
  hasNode(id: string): boolean {
    return this.nodeKind(id) !== null
  }

  /** The group an object or group is in (a missing parent or one that would make a loop counts as none). */
  parentOf(id: string): string | undefined {
    return this.parents.get(id)
  }

  /** The groups around a node, innermost first. */
  ancestors(id: string): string[] {
    const out: string[] = []
    for (let p = this.parents.get(id); p; p = this.parents.get(p)) out.push(p)
    return out
  }

  /** Objects and groups directly inside a group (or at the top, for undefined). */
  childrenOf(group: string | undefined): { groups: GroupData[]; objects: ObjectData[] } {
    return {
      groups: this.groups.filter((g) => this.parents.get(g.id) === group),
      objects: this.objects.filter((o) => this.parents.get(o.id) === group)
    }
  }

  /** Every object and group inside a group, at any depth. */
  descendants(group: string): string[] {
    const out: string[] = []
    const walk = (id: string): void => {
      const { groups, objects } = this.childrenOf(id)
      for (const o of objects) out.push(o.id)
      for (const g of groups) {
        out.push(g.id)
        walk(g.id)
      }
    }
    walk(group)
    return out
  }

  /** false when the node or a group around it is hidden. */
  isShown(id: string): boolean {
    const own = this.getObject(id)?.visible ?? this.getGroup(id)?.visible ?? this.getLight(id)?.visible
    if (own === false) return false
    return this.ancestors(id).every((g) => this.getGroup(g)?.visible !== false)
  }

  /** true when the node or a group around it is locked. */
  isLocked(id: string): boolean {
    if (this.getObject(id)?.locked || this.getGroup(id)?.locked) return true
    return this.ancestors(id).some((g) => this.getGroup(g)?.locked)
  }

  addGroup(g: GroupData): void {
    this.groups.push(copyGroup(g))
    this.syncMeshes()
    this.requestRender()
  }

  updateGroup(id: string, patch: Partial<GroupData>): void {
    const g = this.getGroup(id)
    if (!g) return
    Object.assign(g, patch)
    if (patch.position) g.position = { ...patch.position }
    if (patch.pivot) g.pivot = { ...patch.pivot }
    if (patch.rotation) g.rotation = { ...patch.rotation }
    if (patch.scale !== undefined) g.scale = Math.max(0.001, patch.scale)
    this.syncMeshes()
    this.requestRender()
  }

  /** Deletes a group and everything in it. */
  removeGroup(id: string): void {
    const gone = new Set([id, ...this.descendants(id)])
    this.objects = this.objects.filter((o) => !gone.has(o.id))
    this.groups = this.groups.filter((g) => !gone.has(g.id))
    this.syncMeshes()
    this.requestRender()
  }

  addLight(l: LightData): void {
    this.lights.push(copyLight(cleanLight(l)))
    this.syncLights()
    this.requestRender()
  }

  updateLight(id: string, patch: Partial<LightData>): void {
    const i = this.lights.findIndex((l) => l.id === id)
    if (i < 0) return
    const cur = this.lights[i]
    this.lights[i] = cleanLight({ ...cur, ...patch, position: { ...cur.position, ...patch.position }, target: { ...cur.target, ...patch.target } })
    this.syncLights()
    this.requestRender()
  }

  removeLight(id: string): void {
    this.lights = this.lights.filter((l) => l.id !== id)
    this.syncLights()
    this.requestRender()
  }

  /** Deletes an object, a group (with everything in it) or a light. */
  removeNode(id: string): void {
    const kind = this.nodeKind(id)
    if (kind === 'object') this.removeObject(id)
    else if (kind === 'group') this.removeGroup(id)
    else if (kind === 'light') this.removeLight(id)
  }

  /** The three.js node of an object or group: what its own transform moves. */
  /** The box some objects and groups fill: centre in document pixels, size in pixels. */
  nodesBox(ids: string[]): { center: Vec3; size: { w: number; h: number; d: number } } {
    this.root.updateMatrixWorld(true)
    const box = new Box3()
    for (const id of ids) {
      const n = this.node3d(id)
      if (n) box.expandByObject(n)
    }
    if (box.isEmpty()) return { center: { x: this.width / 2, y: this.height / 2, z: 0 }, size: { w: 0, h: 0, d: 0 } }
    const s = box.getSize(new Vector3())
    return { center: this.worldToDocPoint(box.getCenter(new Vector3())), size: { w: s.x, h: s.y, d: s.z } }
  }

  /** Draws the scene into its layer at high quality, without a progressive render, while the window goes on answering (thumbnails). */
  async drawSoon(samples: number): Promise<void> {
    // The quick preview a new scene asks for isn't needed.
    if (this.frame) cancelAnimationFrame(this.frame)
    this.frame = 0
    await this.drawFine(this.layer.ctx, { ...this.renderSettings, samples }, () => !this.disposed)
  }

  private node3d(id: string): Object3D | null {
    return this.meshes.get(id)?.mesh ?? this.groupNodes.get(id)?.outer ?? null
  }

  /** The frame a node's own coordinates are in: its group's, or the scene's. */
  private parentFrame(id: string): Matrix4 {
    const p = this.parents.get(id)
    const inner = p ? this.groupNodes.get(p)?.inner : null
    this.root.updateMatrixWorld(true)
    return inner ? inner.matrixWorld.clone() : new Matrix4()
  }

  /** A node's transform relative to the scene, in world units. */
  private worldMatrix(id: string): Matrix4 | null {
    const n = this.node3d(id)
    if (!n) return null
    this.root.updateMatrixWorld(true)
    const m = n.matrixWorld.clone()
    // A group's own frame includes the pivot shift, so that its children's coordinates hold.
    const g = this.groupNodes.get(id)
    if (g) m.multiply(g.inner.matrix)
    return m
  }

  /** Sets a node's own transform from a matrix in its parent's frame, keeping a group's pivot. */
  private setLocalMatrix(id: string, m: Matrix4): void {
    const pos = new Vector3(), q = new Quaternion(), sc = new Vector3()
    const o = this.getObject(id)
    if (o) {
      m.decompose(pos, q, sc)
      const e = new Euler().setFromQuaternion(q, 'XYZ')
      // A group's scale moves into the object: everything measured in pixels scales with it, as when the canvas is resized.
      const k = sc.x / Math.max(0.5, o.size.w)
      const scaled = (p: { x: number; y: number }): { x: number; y: number } => ({ x: p.x * k, y: p.y * k })
      // The matrix places the mesh origin; with a moved pivot the stored centre sits apart from it.
      if (o.pivot && Math.abs(k - 1) > 1e-6) o.pivot = { x: o.pivot.x * k, y: o.pivot.y * k, z: o.pivot.z * k }
      if (o.pivot) pos.sub(pivotShift(o.pivot, { x: e.x, y: e.y, z: e.z }))
      Object.assign(o, {
        position: this.worldToDocPoint(pos),
        rotation: { x: e.x, y: e.y, z: e.z },
        size: { w: Math.max(0.5, sc.x), h: Math.max(0.5, sc.y), d: Math.max(0.5, sc.z) }
      })
      if (Math.abs(k - 1) > 1e-6) {
        if (o.points) o.points = o.points.map(scaled)
        if (o.holes) o.holes = o.holes.map((hole) => hole.map(scaled))
        if (o.profile) o.profile = o.profile.map(scaled)
        if (o.path) o.path = o.path.map((p) => ({ x: p.x * k, y: p.y * k, z: p.z * k }))
        if (o.origin) o.origin = { x: o.origin.x * k, y: o.origin.y * k, z: o.origin.z * k }
        if (o.round !== undefined) o.round *= k
        if (o.bevel !== undefined) o.bevel *= k
        if (o.sectionWidth !== undefined) o.sectionWidth *= k
        if (o.sectionHeight !== undefined) o.sectionHeight *= k
        if (o.modifiers) o.modifiers = scaleModifiers(o.modifiers, k)
        if (o.curve) o.curve = mapCurve(o.curve, k)
      }
      return
    }
    const g = this.getGroup(id)
    if (g) {
      const pivot = this.docToWorld(g.pivot.x, g.pivot.y, g.pivot.z)
      m.clone().multiply(new Matrix4().makeTranslation(pivot.x, pivot.y, pivot.z)).decompose(pos, q, sc)
      const e = new Euler().setFromQuaternion(q, 'XYZ')
      Object.assign(g, { position: this.worldToDocPoint(pos), rotation: { x: e.x, y: e.y, z: e.z }, scale: Math.max(0.001, (sc.x + sc.y + sc.z) / 3) })
    }
  }

  /**
   * Moves a node into another group (or out to the top, for undefined)
   * without moving it on screen: its coordinates are converted into the new group's.
   */
  setParent(id: string, parent: string | undefined): void {
    const kind = this.nodeKind(id)
    if (kind !== 'object' && kind !== 'group') throw new Error('Only objects and groups go in groups.')
    if (parent && !this.getGroup(parent)) throw new Error(`There is no group "${parent}".`)
    if (parent && (parent === id || this.ancestors(parent).includes(id))) throw new Error('A group can\'t go inside itself.')
    const world = this.worldMatrix(id)!
    const frame = parent ? this.groupNodes.get(parent)!.inner : null
    this.root.updateMatrixWorld(true)
    const local = (frame ? frame.matrixWorld.clone().invert() : new Matrix4()).multiply(world)
    this.setLocalMatrix(id, local)
    const node = (this.getObject(id) ?? this.getGroup(id))!
    if (parent) node.parent = parent
    else delete node.parent
    this.syncMeshes()
    this.requestRender()
  }

  /** Puts objects and groups in a new group that turns about their middle. */
  makeGroup(ids: string[], name: string): GroupData {
    const list = [...new Set(ids)].filter((id) => {
      const k = this.nodeKind(id)
      return k === 'object' || k === 'group'
    })
    if (!list.length) throw new Error('Give at least one object or group to put in the group.')
    // Grouping inside a group the nodes share keeps the new group there.
    const first = this.parents.get(list[0])
    const parent = list.every((id) => this.parents.get(id) === first) ? first : undefined
    this.root.updateMatrixWorld(true)
    const box = new Box3()
    for (const id of list) box.expandByObject(this.node3d(id)!)
    const centre = box.isEmpty() ? new Vector3() : box.getCenter(new Vector3())
    centre.applyMatrix4(this.parentFrameOf(parent).invert())
    const at = this.worldToDocPoint(centre)
    const g: GroupData = { id: newId('grp'), name, ...(parent ? { parent } : {}), position: { ...at }, pivot: { ...at }, rotation: { x: 0, y: 0, z: 0 }, scale: 1 }
    this.groups.push(g)
    this.syncMeshes()
    for (const id of list) this.setParent(id, g.id)
    return g
  }

  /** Dissolves a group: its children move to the group's own parent and stay where they are on screen. */
  ungroup(id: string): string[] {
    const g = this.getGroup(id)
    if (!g) return []
    const { groups, objects } = this.childrenOf(id)
    const kids = [...groups.map((x) => x.id), ...objects.map((o) => o.id)]
    const parent = this.parents.get(id)
    for (const k of kids) this.setParent(k, parent)
    this.groups = this.groups.filter((x) => x.id !== id)
    this.syncMeshes()
    this.requestRender()
    return kids
  }

  private parentFrameOf(group: string | undefined): Matrix4 {
    const inner = group ? this.groupNodes.get(group)?.inner : null
    this.root.updateMatrixWorld(true)
    return inner ? inner.matrixWorld.clone() : new Matrix4()
  }

  /**
   * The point an object or group turns and scales about, doc pixels in the frame its
   * position is in (its group's, or the scene's). An object's is its middle unless moved.
   */
  pivotPoint(id: string): Vec3 | null {
    const o = this.getObject(id)
    if (o) {
      const p = o.pivot
      return p ? { x: o.position.x + p.x, y: o.position.y + p.y, z: o.position.z + p.z } : { ...o.position }
    }
    const g = this.getGroup(id)
    return g ? { ...g.position } : null
  }

  /** The pivot in the scene's frame, doc pixels: where the gizmo sits. */
  pivotInScene(id: string): Vec3 | null {
    const p = this.pivotPoint(id)
    if (!p) return null
    if (!this.parents.get(id)) return p
    return this.worldToDocPoint(this.docToWorld(p.x, p.y, p.z).applyMatrix4(this.parentFrame(id)))
  }

  /**
   * Moves the pivot of an object or group to `at` (doc pixels, the frame its position is
   * in) without moving it. null puts an object's back in its middle, a group's in the
   * middle of what it holds.
   */
  setPivot(id: string, at: Vec3 | null): void {
    const o = this.getObject(id)
    if (o) {
      const next = objectPivotTo(o.position, o.rotation, o.pivot, at)
      o.position = next.position
      if (next.pivot) o.pivot = next.pivot
      else delete o.pivot
    } else {
      const g = this.getGroup(id)
      if (!g) throw new Error(`There is no 3D object or group with id "${id}".`)
      let to = at
      if (!to) {
        const box = this.contentBox(id)
        const c = box ? this.worldToDocPoint(box.getCenter(new Vector3())) : g.pivot
        to = groupPointOut(g.position, g.rotation, g.scale, g.pivot, c)
      }
      const next = groupPivotTo(g.position, g.rotation, g.scale, g.pivot, to)
      g.position = next.position
      g.pivot = next.pivot
    }
    this.syncMeshes()
    this.requestRender()
  }

  /** setPivot with the point in the scene's frame, as pivotInScene gives it. */
  setPivotInScene(id: string, at: Vec3): void {
    const local = this.parents.get(id) ? this.worldToDocPoint(this.docToWorld(at.x, at.y, at.z).applyMatrix4(this.parentFrame(id).invert())) : at
    this.setPivot(id, local)
  }

  /**
   * Zooms the view by `factor` about a canvas point (doc pixels): the camera moves toward
   * where that point meets the plane it looks at, so the point stays under the pointer.
   * Returns the factor used (zoom stops at 0.05 and 20).
   */
  zoomViewAt(x: number, y: number, factor: number): number {
    const v = this.view
    const z0 = v.zoom ?? 1
    const z1 = Math.max(0.05, Math.min(20, z0 * factor))
    const f = z1 / z0
    if (Math.abs(f - 1) < 1e-9) return 1
    const { position, target } = viewPose(v, this.height)
    const ray = this.docRay(x, y)
    const at = ray.intersectPlane(new Plane().setFromNormalAndCoplanarPoint(position.clone().sub(target).normalize(), target), new Vector3())
    const t = at ? zoomAbout(target, at, f) : target
    this.setView({ zoom: z1, panX: t.x, panY: -t.y, panZ: t.z })
    return f
  }

  /** What the 3D tool moves: an object's position, rotation and size, a group's (scale as size), or a light's position. */
  nodeTransform(id: string): NodeTransform | null {
    const o = this.getObject(id)
    if (o) return { position: { ...o.position }, rotation: { ...o.rotation }, size: { ...o.size } }
    const g = this.getGroup(id)
    if (g) return { position: { ...g.position }, rotation: { ...g.rotation }, size: { w: g.scale, h: g.scale, d: g.scale } }
    const l = this.getLight(id)
    if (l) return { position: { ...l.position }, rotation: { x: 0, y: 0, z: 0 }, size: { w: 1, h: 1, d: 1 } }
    return null
  }

  setNodeTransform(id: string, t: Partial<NodeTransform>): void {
    const kind = this.nodeKind(id)
    if (kind === 'object') this.updateObject(id, t)
    else if (kind === 'group') this.updateGroup(id, { ...(t.position ? { position: t.position } : {}), ...(t.rotation ? { rotation: t.rotation } : {}), ...(t.size ? { scale: t.size.w } : {}) })
    else if (kind === 'light' && t.position) this.updateLight(id, { position: t.position })
  }

  /** A move on screen (doc pixels; z toward the viewer) in the node's own coordinates, which differ inside a turned or scaled group. */
  localDelta(id: string, dx: number, dy: number, dz: number): Vec3 {
    if (!this.parents.get(id)) return { x: dx, y: dy, z: dz }
    const inv = this.parentFrame(id).invert()
    const a = new Vector3(0, 0, 0).applyMatrix4(inv)
    const b = new Vector3(dx, -dy, dz).applyMatrix4(inv)
    const d = b.sub(a)
    return { x: d.x, y: -d.y, z: d.z }
  }

  /** A turn axis given on screen, in the node's own coordinates. */
  localAxis(id: string, axis: Vector3): Vector3 {
    if (!this.parents.get(id)) return axis.clone()
    const q = new Quaternion()
    this.parentFrame(id).decompose(new Vector3(), q, new Vector3())
    return axis.clone().applyQuaternion(q.invert()).normalize()
  }

  /** How far toward the viewer a node's own origin is on screen, doc pixels. */
  worldDepth(id: string): number {
    const l = this.getLight(id)
    if (l) return l.position.z
    const n = this.node3d(id)
    if (!n) return 0
    this.root.updateMatrixWorld(true)
    return new Vector3().setFromMatrixPosition(n.matrixWorld).z
  }

  getObject(id: string): ObjectData | undefined {
    return this.objects.find((o) => o.id === id)
  }

  hasObject(id: string): boolean {
    return this.objects.some((o) => o.id === id)
  }

  addObject(o: ObjectData): void {
    const copy = copyObject(o)
    this.objects.push(copy)
    this.fillSizeRef(copy)
    this.syncMeshes()
    this.requestRender()
  }

  /**
   * The object's size for its glass (materials.ts glassSize): its sides times
   * the scale of every group it is in, as the scene holds them now.
   */
  glassSizeOf(id: string): number {
    const o = this.getObject(id)
    if (!o) return 0
    let k = 1
    const seen = new Set<string>()
    for (let g = o.parent ? this.getGroup(o.parent) : undefined; g && !seen.has(g.id); g = g.parent ? this.getGroup(g.parent) : undefined) {
      seen.add(g.id)
      k *= g.scale > 0 ? g.scale : 1
    }
    return glassSize(o.size, k)
  }

  /**
   * Glass from any source (a file, an import, a paste) whose thickness or
   * attenuation has no reference size takes the object's size now, so it
   * scales from here on and looks as it did. Changes nothing visible.
   */
  private fillSizeRef(o: ObjectData): void {
    if (!o.material || o.material.sizeRef || !scalesWithSize(o.material)) return
    const size = this.glassSizeOf(o.id)
    if (size > 0) o.material = { ...o.material, sizeRef: Math.round(size * 1000) / 1000 }
  }

  updateObject(id: string, patch: Partial<ObjectData>): void {
    const o = this.getObject(id)
    if (!o) return
    // Fill in at the size before the patch: a first resize then scales the glass.
    this.fillSizeRef(o)
    Object.assign(o, patch)
    if (patch.material) this.fillSizeRef(o)
    if (patch.position) o.position = { ...patch.position }
    if (patch.rotation) o.rotation = { ...patch.rotation }
    if (patch.size) o.size = { ...patch.size }
    this.syncMeshes()
    this.requestRender()
  }

  removeObject(id: string): void {
    this.objects = this.objects.filter((o) => o.id !== id)
    this.syncMeshes()
    this.requestRender()
  }

  setLighting(patch: Partial<LightingState>): void {
    this.lighting = { ...this.lighting, ...patch }
    this.syncLights()
    this.requestRender()
  }

  setRender(patch: Partial<RenderSettings>): void {
    this.renderSettings = cleanRender({ ...this.renderSettings, ...patch }, this.renderSettings)
    this.requestRender()
  }

  /** Back to the flat canvas view: no orbit, zoom, pan, lens change or roll. */
  resetView(): void {
    this.view = { yaw: 0, pitch: 0 }
    this.setView({})
  }

  /** Changes the view the layer shows: the active camera's, or the layer's own. */
  setView(patch: Partial<ViewState>): void {
    this.view = cleanView({ ...this.view, ...patch })
    this.viewChanged()
  }

  private viewChanged(): void {
    this.boxCache.clear()
    this.updateCamera()
    this.syncLights()
    this.requestRender()
    if (!this.raised.any()) return
    if (this.viewTimer) clearTimeout(this.viewTimer)
    this.viewTimer = window.setTimeout(() => {
      if (!this.disposed) this.followView()
    }, 250)
  }

  // ── Camera objects ──────────────────────────────────────────────────────

  getCamera(id: string): CameraData | undefined {
    return this.cameras.find((c) => c.id === id)
  }

  private activeCameraData(): CameraData | undefined {
    return this.activeCamera ? this.getCamera(this.activeCamera) : undefined
  }

  /** Adds a camera object. It starts as a copy of the view the layer shows now, and does not become active. */
  addCamera(spec: { name?: string; view?: Partial<ViewState> } = {}): CameraData {
    const number = this.nextShot++
    const c: CameraData = { ...cleanView({ ...this.view, ...(spec.view ?? {}) }), id: newId('cam'), name: spec.name?.trim().slice(0, 80) || `Camera ${number}`, number }
    this.cameras.push(c)
    return c
  }

  /** Changes a camera object's view or name; the canvas follows when it is the active one. */
  setCamera(id: string, patch: Partial<ViewState> & { name?: string }): CameraData {
    const c = this.getCamera(id)
    if (!c) throw new Error(`There is no camera "${id}".`)
    const { name, ...view } = patch
    const next = cleanView({ ...cameraView(c), ...view })
    for (const k of VIEW_KEYS) delete (c as Partial<CameraData>)[k]
    Object.assign(c, next)
    if (name !== undefined && name.trim()) c.name = name.trim().slice(0, 80)
    if (this.activeCamera === id) this.viewChanged()
    return c
  }

  /** Puts a camera object (or the active view, for undefined) at `position`, looking at `target`, both doc pixels. */
  aimCamera(id: string | undefined, position: Vec3, target: Vec3): void {
    const base = id ? cameraView(this.getCamera(id) ?? (() => { throw new Error(`There is no camera "${id}".`) })()) : this.view
    const v = aimView(position, target, this.width, this.height, base)
    if (id) this.setCamera(id, v)
    else this.setView(v)
  }

  /** Where a camera (or the view shown, for undefined) is and what it looks at, doc pixels. */
  cameraPlace(id?: string): { position: Vec3; target: Vec3 } {
    const c = id ? this.getCamera(id) : undefined
    return viewPlace(c ? cameraView(c) : this.view, this.width, this.height)
  }

  removeCamera(id: string): boolean {
    const before = this.cameras.length
    this.cameras = this.cameras.filter((c) => c.id !== id)
    if (this.cameras.length === before) return false
    if (this.activeCamera === id) {
      this.activeCamera = undefined
      this.viewChanged()
    }
    return true
  }

  /** Renders through a camera object, or the layer's own view for undefined. */
  useCamera(id: string | undefined): void {
    if (id && !this.getCamera(id)) throw new Error(`There is no camera "${id}". Call get_canvas_info to see the cameras_3d.`)
    if (this.activeCamera === id) return
    this.activeCamera = id
    this.viewChanged()
  }

  /** The active camera's shot number, 0 for the layer's own view (the timeline's `camera` channel). */
  activeCameraNumber(): number {
    return this.activeCameraData()?.number ?? 0
  }

  useCameraNumber(n: number): void {
    const c = this.cameras.find((x) => x.number === n)
    if (c || n === 0) this.useCamera(c?.id)
  }

  // ── Three.js sync ───────────────────────────────────────────────────────

  private syncAll(): void {
    this.updateCamera()
    this.syncMeshes()
    this.syncLights()
  }

  /** Works out every node's parent group, leaving out parents that are missing or would make a loop. */
  private resolveParents(): void {
    this.parents.clear()
    const groups = new Map(this.groups.map((g) => [g.id, g]))
    const okGroup = new Map<string, boolean>()
    const groupOk = (id: string): boolean => {
      const known = okGroup.get(id)
      if (known !== undefined) return known
      const seen = new Set<string>()
      let cur: string | undefined = id
      let ok = true
      while (cur) {
        if (seen.has(cur)) {
          ok = false
          break
        }
        seen.add(cur)
        const p: string | undefined = groups.get(cur)?.parent
        if (p && !groups.has(p)) break
        cur = p
      }
      okGroup.set(id, ok)
      return ok
    }
    for (const g of this.groups) if (g.parent && groups.has(g.parent) && groupOk(g.id)) this.parents.set(g.id, g.parent)
    for (const o of this.objects) if (o.parent && groups.has(o.parent) && groupOk(o.parent)) this.parents.set(o.id, o.parent)
  }

  private syncGroups(): void {
    this.resolveParents()
    const seen = new Set<string>()
    for (const g of this.groups) {
      seen.add(g.id)
      let entry = this.groupNodes.get(g.id)
      if (!entry) {
        const outer = new Group(), inner = new Group()
        outer.add(inner)
        outer.userData.groupId = g.id
        entry = { outer, inner }
        this.groupNodes.set(g.id, entry)
      }
      entry.outer.position.copy(this.docToWorld(g.position.x, g.position.y, g.position.z))
      entry.outer.rotation.set(g.rotation.x, g.rotation.y, g.rotation.z, 'XYZ')
      entry.outer.scale.setScalar(Math.max(0.001, g.scale))
      entry.inner.position.copy(this.docToWorld(g.pivot.x, g.pivot.y, g.pivot.z)).negate()
      entry.outer.visible = g.visible !== false
    }
    for (const [id, entry] of this.groupNodes) {
      if (seen.has(id)) continue
      entry.outer.removeFromParent()
      this.groupNodes.delete(id)
    }
    for (const g of this.groups) {
      const entry = this.groupNodes.get(g.id)!
      const p = this.parents.get(g.id)
      const into = p ? this.groupNodes.get(p)!.inner : this.root
      if (entry.outer.parent !== into) into.add(entry.outer)
    }
  }

  private syncMeshes(): void {
    this.syncGroups()
    this.graphs.begin()
    const seen = new Set<string>()
    for (const o of this.objects) {
      seen.add(o.id)
      const step = graphOnTop(o), made = step ? askGraph(o, step, false, this.modCtx) : null
      const geoKey = made ? this.graphKey(made) : step ? 'geo|waiting' : hasModifiers(o) ? `mod|${modifiedKey(o, this.modCtx)}` : geometryKey(o)
      const build = (): BufferGeometry => (step ? this.graphGeometry(o, made, step.base ?? o.size) : this.buildGeometry(o))
      let entry = this.meshes.get(o.id)
      const { pKey, matKey } = this.lookKeys(o, geoKey, entry?.relief)
      if (entry?.base) {
        // Skinning swaps in its own geometry each sync: start again from the built one.
        entry.mesh.geometry = entry.base
        entry.base = undefined
      }
      if (entry?.plain) {
        // And so does raised detail.
        entry.mesh.geometry = entry.plain
        entry.plain = undefined
      }
      const live = this.live.get(o.id)
      if (entry && live) {
        // A sculpt in progress draws its own geometry until it is committed.
        if (entry.mesh.geometry !== live) {
          this.releaseGeometry(entry.mesh.geometry)
          entry.mesh.geometry = live
          entry.geoKey = 'live'
        }
      } else if (!entry) {
        const geometry = build()
        const mesh = new Mesh(geometry, this.dress(o, geometry, geoKey, pKey))
        this.prepareMesh(mesh, mesh, o.id)
        mesh.raycast = raycastRaised
        entry = { mesh, geoKey, matKey }
        this.meshes.set(o.id, entry)
      } else {
        if (entry.geoKey !== geoKey) {
          this.releaseGeometry(entry.mesh.geometry)
          entry.mesh.geometry = build()
          entry.geoKey = geoKey
        }
        if (entry.matKey !== matKey) {
          this.redress(entry, this.dress(o, entry.mesh.geometry, geoKey, pKey, entry.relief))
          entry.matKey = matKey
          materialsOf(entry.pathMat).forEach(disposeMaterial)
          entry.pathMat = undefined
        }
      }
      const m = entry.mesh, owner = m
      if (step && made && !live) {
        entry.graph = drawGraph(entry.graph, made, o, step.base ?? o.size, { mesh: m, get: (id) => this.getObject(id), prepare: (x) => this.prepareMesh(x, owner, o.id) })
      } else if (entry.graph) {
        dropGraphDraw(entry.graph)
        entry.graph = undefined
      }
      m.position.copy(this.meshOrigin(o))
      m.rotation.set(o.rotation.x, o.rotation.y, o.rotation.z, 'XYZ')
      m.scale.set(Math.max(0.5, o.size.w), Math.max(0.5, o.size.h), Math.max(0.5, o.size.d))
      m.visible = o.visible !== false
      const p = this.parents.get(o.id)
      const into = p ? this.groupNodes.get(p)!.inner : this.root
      if (m.parent !== into) into.add(m)
    }
    for (const [id, entry] of this.meshes) {
      if (seen.has(id)) continue
      entry.mesh.removeFromParent()
      this.releaseGeometry(entry.plain ?? entry.base ?? entry.mesh.geometry)
      entry.skinGeo?.dispose()
      entry.poseGeo?.dispose()
      entry.bent?.geometry.dispose()
      dropGraphDraw(entry.graph)
      materialsOf(entry.mesh.material).forEach(disposeMaterial)
      materialsOf(entry.was).forEach(disposeMaterial)
      materialsOf(entry.pathMat).forEach(disposeMaterial)
      releasePaint([id])
      this.meshes.delete(id)
    }
    // Draw order follows the object list (later objects on top when equal depth).
    this.objects.forEach((o, i) => {
      const e = this.meshes.get(o.id)
      if (e) for (const m of [e.mesh, ...partsUnder(e.mesh)]) m.renderOrder = i
    })
    this.syncBones()
    this.root.updateMatrixWorld(true)
    this.solveIk()
    this.applyConstraints()
    this.syncRaised()
    this.applySkins()
    this.graphs.end()
    this.boxCache.clear()
    this.syncShadowPlane()
  }

  /** What every mesh of an object has; `of` is the object's own. */
  private prepareMesh(mesh: Mesh, of: Mesh, id: string): void {
    // Subsurface glow in the quick views follows how thick the object is as drawn.
    mesh.onBeforeRender = () => {
      const ws = of.getWorldScale(SSS_SCALE)
      const size = glassSize({ w: ws.x, h: ws.y, d: ws.z })
      for (const m of materialsOf(mesh.material)) {
        fitSubsurface(m, size)
        fitCraft(m, size)
      }
    }
    mesh.castShadow = true
    mesh.receiveShadow = true
    mesh.userData.objectId = id
  }

  private graphKey(made: GeoResult): string {
    const main = mainPart(made)
    return `geo|${made.key}${main?.colored ? '|tinted' : ''}${main?.open ? '|open' : ''}`
  }

  private graphGeometry(o: ObjectData, made: GeoResult | null, base: ObjectData['size']): BufferGeometry {
    if (made?.issues.length) this.issues.set(o.id, made.issues)
    else this.issues.delete(o.id)
    const g = mainGeometry(made, base)
    groupTiles(g, gridOf(o))
    return g
  }

  // ── Raised detail ───────────────────────────────────────────────────────

  private raised = new RaisedDetail(() => {
    if (this.disposed) return
    this.syncMeshes()
    this.requestRender()
  })
  /** The view moved: how fine raised detail is may have to follow once it stops. */
  private viewTimer: number | null = null

  /** Swaps in the raised shape of every object that has one, as far as it is ready (relief.ts). */
  private syncRaised(): void {
    if (this.viewTimer) clearTimeout(this.viewTimer)
    this.viewTimer = null
    const wishes: RaiseWish[] = []
    for (const o of this.objects) {
      if (!o.material?.displacement) continue
      const entry = this.meshes.get(o.id)
      const size = this.glassSizeOf(o.id)
      const d = displacementAt(o.material, size)
      if (!entry || !d || this.live.has(o.id) || !this.shown(entry.mesh) || !entry.mesh.geometry.getAttribute('position').count) continue
      // The amount counts the groups' scale in; the shape is raised below them.
      const k = size / glassSize(o.size) || 1
      wishes.push({
        id: o.id, object: o, geometry: entry.mesh.geometry, geoKey: entry.geoKey, displacement: { ...d, amount: d.amount / k },
        view: this.raiseView(entry.mesh, o, k), bends: !!(o.skin || o.shapeKeys?.length || o.pointCache)
      })
    }
    const shapes = this.raised.update(wishes)
    for (const o of this.objects) {
      const entry = this.meshes.get(o.id)
      if (!entry) continue
      const shape = shapes.get(o.id)
      entry.shape = shape
      if (shape) {
        entry.plain = entry.mesh.geometry
        entry.mesh.geometry = shape.geometry
        groupTiles(shape.geometry, gridOf(o))
      }
      // Coarse versions come and go under a slider: only a finished one is worth a new material.
      if (shape?.draft && entry.relief) continue
      const was = entry.relief
      entry.relief = shape && (shape.coarse.amount > 0 || shape.paint > 0) ? { coarse: shape.coarse, paint: shape.paint } : undefined
      if (was?.coarse.key === entry.relief?.coarse.key && was?.paint === entry.relief?.paint) continue
      const { pKey, matKey } = this.lookKeys(o, entry.geoKey, entry.relief)
      if (matKey === entry.matKey || this.live.has(o.id)) continue
      this.redress(entry, this.dress(o, entry.plain ?? entry.mesh.geometry, entry.geoKey, pKey, entry.relief))
      entry.matKey = matKey
      materialsOf(entry.pathMat).forEach(disposeMaterial)
      entry.pathMat = undefined
    }
  }

  /** The camera as an object sees it, in its own pixels (`k`: the scale of the groups it is in). */
  private raiseView(mesh: Mesh, o: ObjectData, k: number): RaiseView {
    const m = this.camera.matrixWorldInverse.clone().multiply(mesh.matrixWorld)
      .multiply(new Matrix4().makeScale(1 / Math.max(0.5, o.size.w), 1 / Math.max(0.5, o.size.h), 1 / Math.max(0.5, o.size.d)))
    const e = m.elements.map((v, i) => (i % 4 === 3 ? v : v / k))
    return { matrix: e, focal: this.height / 2 / Math.tan((this.fov * DEG) / 2), width: this.width, height: this.height }
  }

  /** Raised detail as it is drawn: triangles, how fine they were asked for and are, and whether it is still being made. */
  raisedInfo(id: string): RaisedInfo | null {
    return this.raised.info(id)
  }

  /** Waits for raised detail to be finished. Pictures, renders and files call this first. */
  async shapesReady(): Promise<void> {
    await picturesReady()
    this.followView()
    // Graphs first: their shapes may have detail raised on them, or be what another graph uses.
    // A picture of another moment may have been the last: files show the playhead's.
    if (this.graphAnim || this.graphTime !== null) {
      const t = playheadTime(), anim = this.layer.motion ? sampleScene(this.layer.motion, t, motionDoc()) : null
      this.poseGraphs({ objects: {}, values: {}, ...anim, time: t }, false)
    }
    while (!this.disposed && (this.graphs.pending() || this.raised.pending())) await (this.graphs.pending() ? this.graphs.ready() : this.raised.ready())
  }

  /** The same for a caller that can't wait: works it out here and now. */
  private finishShapes(): void {
    // Large paint still being composited, too.
    finishPaint()
    this.followView()
    // One graph's answer can change what another one is asked.
    for (let i = 0; i < 8 && this.graphs.pending() && this.graphs.finish(); i++) this.syncMeshes()
    if (!this.raised.pending() || !this.raised.finish()) return
    this.syncMeshes()
    this.requestRender()
  }

  /** The timeline's last move, for raised detail: when, and to where. */
  private move = { time: NaN, at: -Infinity, on: false, timer: null as number | null }

  /** Whether the timeline is running or being dragged. Asks for the still picture once it stops. */
  private onTheMove(time: number): boolean {
    const m = this.move, now = performance.now()
    if (time !== m.time) {
      m.on = now - m.at < 250
      m.time = time
      m.at = now
    } else if (now - m.at >= 180) m.on = false
    const on = m.on || useMotion.getState().playing
    if (on) {
      if (m.timer) clearTimeout(m.timer)
      m.timer = window.setTimeout(() => {
        m.timer = null
        if (!this.disposed) editor.invalidate()
      }, 200)
    }
    return on
  }

  private followView(): void {
    if (!this.viewTimer) return
    this.syncMeshes()
    this.requestRender()
  }

  /** The keys of an object's paint and material. Raised detail is geometry, so its settings remake neither. */
  private lookKeys(o: ObjectData, geoKey: string, relief?: MeshEntry['relief']): { pKey: string; matKey: string } {
    const look = plainLook(o)
    const pKey = paintKey(look, geoKey, relief?.paint)
    return { pKey, matKey: materialKey({ ...look, paintKey: pKey, coarse: relief?.coarse, ...graphLook(geoKey) }) }
  }

  /** An object's skin weights for the points it is drawn with. */
  private skinWeights(o: ObjectData, entry: MeshEntry | undefined, shape = entry?.shape): Float32Array | null {
    const w = (o.skin && getData(o.skin.weights)) as Float32Array | null | undefined
    const r = shape?.recipe
    if (!w || !r || !entry?.plain || w.length !== (entry.plain.getAttribute('position')?.count ?? 0) * WEIGHT_STRIDE) return w ?? null
    if (entry.weights?.from !== w || entry.weights.recipe !== r) entry.weights = { from: w, recipe: r, spread: spreadWeights(r, w, WEIGHT_STRIDE) }
    return entry.weights.spread
  }

  /** false when the three.js node or anything above it is hidden. */
  private shown(n: Object3D): boolean {
    for (let x: Object3D | null = n; x && x !== this.scene; x = x.parent) if (!x.visible) return false
    return true
  }

  /** The object's material; over texture tiles that have pictures, one per tile. */
  private dress(o: ObjectData, geometry: BufferGeometry, geoKey: string, pKey: string, relief?: MeshEntry['relief'], full = false): Material | Material[] {
    const made = this.paintedSpecs(o, geometry, geoKey, pKey, relief, full).map((s) => makeMaterial(s))
    return made.length === 1 ? made[0] : made
  }

  /** Gives an object a new material; the old one stays to be shown until the new one can be drawn. */
  private redress(entry: MeshEntry, next: Material | Material[]): void {
    entry.was = this.patterns.replaced(entry)
    entry.mesh.material = next
  }

  /** Materials that work their patterns out as they are drawn: their shaders compile in the background. */
  private patterns = new LiveDraws(() => {
    // Whatever changed meanwhile is in this draw, too.
    if (!this.disposed) this.requestRender()
  })

  /** Waits until every pattern can be drawn. False when `going` said to stop. `warm` starts more shaders that will be needed. */
  private async patternsReady(warm: () => void = () => {}, going: () => boolean = () => true): Promise<boolean> {
    const r = getRenderer()
    for (let first = true; r && going() && !this.disposed; first = false) {
      if (!this.patterns.late(r, this.dressedMeshes(), false, first ? warm : () => {}).size) return true
      await pause(15)
    }
    return going()
  }

  /** What a file shows an object with: its materials as pictures, all at full size, whatever the view makes do with. */
  private fileMaterials(o: ObjectData, e: MeshEntry): Material | Material[] {
    const m = this.fullMaterials(o, e)
    return Array.isArray(m) ? m.map((x) => withPictures(x)) : withPictures(m)
  }

  private fullMaterials(o: ObjectData, e: MeshEntry): Material | Material[] {
    if (!viewReduced(o.id)) return e.mesh.material
    return this.dress(o, e.plain ?? e.mesh.geometry, e.geoKey, this.lookKeys(o, e.geoKey, e.relief).pKey, e.relief, true)
  }

  /** An object's geometry cut into its texture tiles. Kept until the geometry changes or is bent again. */
  private tilePieces(o: ObjectData, e: MeshEntry): TilePart[] {
    const from = e.mesh.geometry, pos = from.getAttribute('position') as BufferAttribute
    const key = `${from.uuid}|${pos.version}|${pos.count}`
    if (e.pieces?.key !== key) {
      for (const p of e.pieces?.parts ?? []) p.geometry.dispose()
      e.pieces = { key, from, parts: splitTiles(from, gridOf(o)) }
    }
    return e.pieces!.parts
  }

  /** The object as its material sees it, with its paint composited over its UVs, if it has paint: once for each texture tile. */
  private paintedSpecs(full: ObjectData, geometry: BufferGeometry, geoKey: string, pKey: string, relief?: MeshEntry['relief'], fullSize = false): MaterialSpec[] {
    const o: MaterialSpec & ObjectData = { ...plainLook(full), ...(relief?.coarse.amount ? { coarse: relief.coarse } : {}), ...graphLook(geoKey) }
    let painted: ReturnType<typeof composePaint> = null
    try {
      if (pKey) painted = composePaint(o, geometry, geoKey, pKey, relief?.paint, fullSize)
    } catch (err) {
      this.issues.set(o.id, [`Its paint couldn't be drawn: ${err instanceof Error ? err.message : String(err)}`])
    }
    const tiles = gridOf(o) ** 2
    if (tiles === 1) return [painted ? { ...o, painted: painted[0], paintKey: pKey } : o]
    // Without pictures of their own the tiles all look alike: one material repeats over them.
    if (!painted && !hasTileMaps(o.mesh)) return [o]
    return Array.from({ length: tiles }, (_, tile) => ({ ...o, tile, ...(painted ? { painted: painted[tile], paintKey: pKey } : {}) }))
  }

  /**
   * What painting onto an object needs: the camera as the canvas sees it, and
   * every shown mesh (for what hides what), with world matrices up to date.
   */
  paintView(): { camera: PerspectiveCamera; meshes: Mesh[]; width: number; height: number } {
    this.updateCamera()
    this.scene.updateMatrixWorld(true)
    this.camera.updateMatrixWorld(true)
    const meshes = [...this.meshes.values()].map((e) => e.mesh).filter((m) => this.shown(m))
    return { camera: this.camera, meshes, width: this.width, height: this.height }
  }

  /** The geometry the object is drawn with (unit box, scaled by its size), and its key. */
  /** Point caches (cloth, soft bodies) move the scene on their own over time. */
  timed(): boolean {
    return this.objects.some((o) => (o.pointCache && o.visible !== false) || o.smoke || this.graphMoves(o))
  }

  /** Runs an object's smoke to the end of the timeline and says where it got to (null without a GPU). */
  smokeStats(id: string): SmokeStats | null {
    const r = getRenderer()
    if (!r) return null
    this.root.updateMatrixWorld(true)
    return this.smoke.stats(id, this.smokeFrame(r))
  }

  private smokeFrame(r: WebGLRenderer): Parameters<SmokeStage['prepare']>[0] {
    return {
      r,
      objects: this.objects,
      meshOf: (id) => this.meshes.get(id)?.mesh ?? null,
      root: this.root,
      scene: this.scene,
      time: this.smokeTime ?? playheadTime(),
      posing: this.posing,
      ref: this.baseDistance
    }
  }

  /** `rest`: the shape before the rig's bones bend it, with the same points. */
  objectMesh(id: string): { geometry: BufferGeometry; rest: BufferGeometry; key: string; mesh: Mesh } | null {
    const e = this.meshes.get(id), whole = e && this.wholeGraph(e)
    if (e && whole) return { geometry: whole, rest: whole, key: e.geoKey, mesh: e.mesh }
    // Paint, UVs and sculpting work on the shape itself, not on its raised detail.
    return e ? { geometry: e.plain ?? e.mesh.geometry, rest: e.plain ?? e.base ?? e.mesh.geometry, key: e.geoKey, mesh: e.mesh } : null
  }

  private live = new Map<string, BufferGeometry>()

  /**
   * Draws `geometry` (unit box, shared: the caller disposes it) for the object
   * instead of its own, for live sculpting; null goes back to its own.
   */
  setLiveGeometry(id: string, geometry: BufferGeometry | null): void {
    if (geometry) {
      const o = this.getObject(id)
      if (o) groupTiles(geometry, gridOf(o))
      this.live.set(id, geometry)
    } else {
      this.live.delete(id)
      const e = this.meshes.get(id)
      // Force a rebuild from the object's mesh.
      if (e) e.geoKey = ''
    }
    this.syncMeshes()
    this.requestRender()
  }

  /** Set while a tool of the 3D space works on this scene: what it sees through in place of the scene's camera (lens.ts). */
  lens: Lens | null = null

  /** Runs a tool with the scene seen through a lens. */
  through<T>(lens: Lens, fn: () => T): T {
    const was = this.lens
    this.lens = lens
    try {
      return fn()
    } finally {
      this.lens = was
    }
  }

  /** The ray under a canvas point (or a point of the lens), in world space. */
  docRay(x: number, y: number): Ray {
    if (this.lens) return this.lens.ray(x, y)
    this.updateCamera()
    this.camera.updateMatrixWorld(true)
    const r = new Raycaster()
    r.setFromCamera(new Vector2((x / this.width) * 2 - 1, -((y / this.height) * 2 - 1)), this.camera)
    return r.ray.clone()
  }

  /** World matrix of an object's true space (its pixels around its centre, y up), or null. */
  trueToWorld(id: string): Matrix4 | null {
    const e = this.meshes.get(id)
    const o = this.objects.find((x) => x.id === id)
    if (!e || !o) return null
    this.root.updateMatrixWorld(true)
    return e.mesh.matrixWorld.clone().multiply(new Matrix4().makeScale(1 / Math.max(0.5, o.size.w), 1 / Math.max(0.5, o.size.h), 1 / Math.max(0.5, o.size.d)))
  }

  /** A world point on the canvas, in doc pixels. */
  worldToCanvas(p: Vector3): { x: number; y: number } {
    if (this.lens) return this.lens.project(p)
    this.updateCamera()
    this.camera.updateMatrixWorld(true)
    return this.ndcToDoc(p.clone().project(this.camera))
  }

  private buildGeometry(o: ObjectData): BufferGeometry {
    if (!hasModifiers(o)) {
      this.issues.delete(o.id)
      const plain = objectGeometry(o)
      groupTiles(plain, gridOf(o))
      return plain
    }
    const { geometry, issues } = modifiedGeometry(o, this.modCtx)
    groupTiles(geometry, gridOf(o))
    if (issues.length) this.issues.set(o.id, issues)
    else this.issues.delete(o.id)
    return geometry
  }

  private releaseGeometry(g: BufferGeometry): void {
    if (!g.userData.shared) g.dispose()
  }

  private syncShadowPlane(): void {
    const plane = this.shadowPlane
    plane.visible = this.lighting.shadows && [...this.meshes.values()].some(({ mesh }) => this.shown(mesh))
    if (!plane.visible) return
    // Bounding boxes read world matrices, and parents' are stale until something updates them.
    this.root.updateMatrixWorld(true)
    let back = 0
    const box = new Box3()
    for (const { mesh } of this.meshes.values()) {
      if (!this.shown(mesh)) continue
      box.setFromObject(mesh)
      back = Math.min(back, box.min.z)
    }
    plane.position.set(0, 0, back - 2)
    plane.scale.set(this.width * 4, this.height * 4, 1)
  }

  private syncLights(): void {
    const p = presetByName(this.lighting.preset)
    const k = Math.max(0, Math.min(2, this.lighting.intensity))
    const d = this.distance
    this.hemi.color.set(p.skyColor)
    this.hemi.groundColor.set(p.groundColor)
    this.hemi.intensity = p.hemi * k
    this.hemi.position.set(0, 1, 0)

    const dir = this.lighting.direction * DEG
    const el = p.elevation * DEG
    const R = d * 2
    this.key.color = new Color(p.keyColor)
    this.key.intensity = p.key * k
    this.key.position.set(Math.sin(dir) * Math.cos(el) * R, Math.cos(dir) * Math.cos(el) * R, Math.sin(el) * R + d * 0.2)
    this.key.target.position.set(0, 0, 0)
    this.key.castShadow = false
    // Same direction as the key light, but steep: a short offset shadow.
    const sel = 68 * DEG
    this.shadowLight.position.set(Math.sin(dir) * Math.cos(sel) * R, Math.cos(dir) * Math.cos(sel) * R, Math.sin(sel) * R)
    this.shadowLight.target.position.set(0, 0, 0)
    this.shadowLight.castShadow = this.lighting.shadows
    const span = Math.max(this.width, this.height) * 0.9
    const sc = this.shadowLight.shadow.camera
    sc.left = -span
    sc.right = span
    sc.top = span
    sc.bottom = -span
    sc.near = 1
    sc.far = R * 3
    sc.updateProjectionMatrix()

    this.fill.color = new Color(p.fillColor)
    this.fill.intensity = p.fill * k
    this.fill.position.set(-Math.sin(dir) * R, -Math.cos(dir) * R * 0.6, R * 0.5)
    this.fill.target.position.set(0, 0, 0)

    // The rim light sits behind the objects, across from the key light.
    this.rim.color = new Color(p.rimColor ?? '#ffffff')
    this.rim.intensity = (p.rim ?? 0) * k
    this.rim.position.set(-Math.sin(dir) * R * 0.75, Math.cos(dir) * R * 0.45, -R * 0.85)
    this.rim.target.position.set(0, 0, 0)

    const hdri = this.lighting.hdri
    if (hdri) {
      this.scene.environmentIntensity = Math.max(0, hdri.intensity) * k
      this.scene.environmentRotation.set(0, (hdri.rotation ?? 0) * DEG, 0)
      this.scene.backgroundIntensity = Math.max(0, hdri.intensity) * k
      this.scene.backgroundRotation.set(0, (hdri.rotation ?? 0) * DEG, 0)
    } else {
      this.scene.environmentIntensity = p.env * (0.5 + 0.5 * k)
      // The studio surroundings are laid out for light from the upper left; turn them with the light.
      this.scene.environmentRotation.set(0, 0, p.envKind && p.envKind !== 'room' ? (this.lighting.direction - 315) * DEG : 0)
    }
    this.syncLamps(k)
    this.syncShadowPlane()
  }

  /** The light objects, as three.js lights. `k` is the lighting's overall brightness. */
  private syncLamps(k = Math.max(0, Math.min(2, this.lighting.intensity))): void {
    const ref = this.baseDistance
    const seen = new Set<string>()
    for (const l of this.lights) {
      seen.add(l.id)
      let entry = this.lightNodes.get(l.id)
      if (entry && entry.kind !== l.kind) {
        this.disposeLamp(entry)
        entry = undefined
      }
      if (!entry) {
        const light: UserLight =
          l.kind === 'point' ? new PointLight() : l.kind === 'spot' ? new SpotLight() : l.kind === 'area' ? new RectAreaLight() : new DirectionalLight()
        light.userData.lightId = l.id
        this.lamps.add(light)
        if ('target' in light) this.lamps.add(light.target)
        if (!(light instanceof RectAreaLight)) {
          light.shadow.mapSize.set(1024, 1024)
          light.shadow.bias = -0.0005
          light.shadow.normalBias = 1.5
        }
        entry = { kind: l.kind, light }
        this.lightNodes.set(l.id, entry)
      }
      const light = entry.light
      const pos = this.docToWorld(l.position.x, l.position.y, l.position.z)
      const tgt = this.docToWorld(l.target.x, l.target.y, l.target.z)
      const power = Math.max(0, l.power) * k * KEY_STRENGTH
      light.color.set(l.color)
      light.visible = l.visible !== false
      if (light instanceof PointLight || light instanceof SpotLight) {
        light.position.copy(pos)
        light.decay = 2
        light.distance = 0
        light.intensity = power * ref * ref
        light.shadow.camera.near = Math.max(1, ref * 0.01)
        light.shadow.camera.far = ref * 10
        if (light instanceof SpotLight) {
          light.angle = (Math.max(1, Math.min(179, l.angle)) / 2) * DEG
          light.penumbra = Math.max(0, Math.min(1, l.blend))
          light.target.position.copy(tgt)
          light.target.updateMatrixWorld(true)
        }
      } else if (light instanceof RectAreaLight) {
        light.position.copy(pos)
        light.width = Math.max(1, l.width)
        light.height = Math.max(1, l.height)
        // Luminance that gives the same light at the reference distance as a point light of the same power.
        light.intensity = (power * ref * ref) / (light.width * light.height)
        light.lookAt(tgt)
      } else {
        const dir = pos.clone().sub(tgt)
        if (dir.lengthSq() < 1e-6) dir.set(0, 0, 1)
        light.position.copy(tgt).addScaledVector(dir.normalize(), ref * 2)
        light.target.position.copy(tgt)
        light.target.updateMatrixWorld(true)
        light.intensity = power
        const span = Math.max(this.width, this.height) * 0.9
        const sc = light.shadow.camera
        sc.left = -span
        sc.right = span
        sc.top = span
        sc.bottom = -span
        sc.near = 1
        sc.far = ref * 6
        sc.updateProjectionMatrix()
      }
      light.castShadow = l.shadows && l.kind !== 'area' && light.visible
      light.updateMatrixWorld(true)
    }
    // Suns first, then the strongest.
    const casting = [...this.lightNodes.values()].map((e) => e.light).filter((l) => l.castShadow)
    casting.sort((a, b) => Number(b instanceof DirectionalLight) - Number(a instanceof DirectionalLight) || b.intensity - a.intensity)
    for (const l of casting.slice(MOST_SHADOW_LIGHTS)) l.castShadow = false
    for (const [id, entry] of this.lightNodes) {
      if (seen.has(id)) continue
      this.disposeLamp(entry)
      this.lightNodes.delete(id)
    }
  }

  /**
   * One shadow stand-in per visible area light while any of them casts shadows: a spot
   * light of no strength at the panel, aimed at the objects, whose shadow dims the panel's
   * light (renderer.ts). Its blur follows the panel's size; the high-quality render also
   * moves it over the panel each pass, for a true soft edge. The path tracer and Blender
   * never see it: they light with the panels themselves.
   */
  private syncAreaShadows(): void {
    const panels = this.lamps.children.filter((c): c is RectAreaLight => c instanceof RectAreaLight && c.visible)
    const wanted = panels.some((p) => this.getLight(p.userData.lightId as string)?.shadows) ? panels.length : 0
    while (this.areaProxies.length > wanted) {
      const s = this.areaProxies.pop()!
      s.target.removeFromParent()
      s.removeFromParent()
      s.shadow.map?.dispose()
      s.dispose()
    }
    while (this.areaProxies.length < wanted) {
      const s = new SpotLight(0xffffff, 0)
      s.castShadow = true
      s.shadow.mapSize.set(1024, 1024)
      s.shadow.bias = -0.0005
      s.shadow.normalBias = 1.5
      this.areaShadows.add(s, s.target)
      this.areaProxies.push(s)
    }
    if (!wanted) return
    // What the shadows fall from: the objects' bounds.
    this.root.updateMatrixWorld(true)
    const box = new Box3()
    for (const { mesh } of this.meshes.values()) if (this.shown(mesh)) box.expandByObject(mesh)
    const sphere = box.isEmpty() ? new Sphere(new Vector3(), Math.max(this.width, this.height) / 2) : box.getBoundingSphere(new Sphere())
    const ref = this.baseDistance
    panels.forEach((p, i) => {
      const s = this.areaProxies[i]
      const l = this.getLight(p.userData.lightId as string)
      s.position.copy(p.position)
      s.target.position.copy(sphere.center)
      const dist = Math.max(1, p.position.distanceTo(sphere.center))
      // Wide enough for the objects and the floor around them.
      s.angle = Math.max(5 * DEG, Math.min(80 * DEG, Math.atan((sphere.radius * 1.6) / dist)))
      s.penumbra = 0
      s.shadow.intensity = l?.shadows ? 1 : 0
      s.shadow.camera.near = Math.max(1, ref * 0.01)
      s.shadow.camera.far = dist + sphere.radius * 4 + ref
      // A panel's penumbra is its size times the gap from occluder to receiver over the light's
      // distance; the objects' extent stands in for the gap. The blur (PCF) reaches about ten texels
      // cleanly, so a soft panel gets a coarser map whose texels are a tenth of its penumbra.
      const penumbra = (Math.max(p.width, p.height) * sphere.radius) / dist
      const span = 2 * dist * Math.tan(s.angle)
      const size = Math.min(2048, Math.max(256, 2 ** Math.round(Math.log2((span * 10) / Math.max(1, penumbra)))))
      if (s.shadow.mapSize.x !== size) {
        s.shadow.mapSize.set(size, size)
        s.shadow.map?.dispose()
        s.shadow.map = null
      }
      s.shadow.radius = Math.max(1, Math.min(10, penumbra / (span / size) / 2))
      // The panel's half-extents, for the high-quality render's jitter.
      const q = p.quaternion
      s.userData.panel = { u: new Vector3(p.width / 2, 0, 0).applyQuaternion(q), v: new Vector3(0, p.height / 2, 0).applyQuaternion(q) }
      s.updateMatrixWorld(true)
      s.target.updateMatrixWorld(true)
    })
  }

  private disposeLamp(entry: LightEntry): void {
    const light = entry.light
    if ('target' in light) light.target.removeFromParent()
    light.removeFromParent()
    if (!(light instanceof RectAreaLight)) light.shadow.map?.dispose()
    light.dispose()
  }

  // ── Rendering ───────────────────────────────────────────────────────────

  requestRender(): void {
    if (this.disposed) return
    if (this.viewer) {
      // The space draws the change; the canvas's picture is due when someone needs it (settle).
      this.drawn++
      this.frame ||= WAITS
      this.viewer()
      return
    }
    if (this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      if (this.canGoLive()) this.goLive()
      else this.render()
    })
  }

  // ── The live view: path-traced pictures that follow what is being moved ──

  /** Something changed since the live picture in progress was begun. */
  private liveDue = false
  private living: Promise<void> | null = null
  /** Size of the live pictures, as a step of LIVE_SIZES. */
  private liveSize = 1
  /** Too heavy a scene to follow: quick previews until then, ms. */
  private liveAgain = 0
  /** Live pictures shown and how long the last took from the change to the canvas, for tests. */
  followed = { shown: 0, ms: 0 }

  /** Whether the engine can follow changes now. Whatever isn't ready yet (patterns, detail, smoke) is drawn the quick way first. */
  private canGoLive(): boolean {
    return this.renderSettings.quality === 'path' && this.objects.length > 0 && !this.disposed && !document.hidden && canFollow() && performance.now() > this.liveAgain &&
      !stillBusy && !awaited && !this.raised.pending() && !paintPending() && !this.patterns.waiting && !this.smoke.any(this.objects)
  }

  /** Traces small clean pictures of the scene, one after the other, for as long as it changes; then the full one. */
  private goLive(): void {
    // What was in progress no longer shows the scene.
    this.stopPath()
    this.drawn++
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = null
    this.stale = true
    this.liveDue = true
    this.living ??= this.follow().catch(() => false).then((ok) => {
      this.living = null
      if (this.disposed || !this.stale || this.path || this.awaited) return
      if (!ok) this.render()
      else if (this.liveDue) this.goLive()
      else this.settleTimer = window.setTimeout(() => this.settle(true), LIVE_PAUSE)
    })
  }

  /** False when it can't go on, and the quick preview has to do. */
  private async follow(): Promise<boolean> {
    while (this.liveDue) {
      this.liveDue = false
      if (this.frame) {
        // A change that waits for its frame is in this picture already.
        cancelAnimationFrame(this.frame)
        this.frame = 0
        this.drawn++
      }
      const start = performance.now(), drawn = this.drawn
      if (!(await this.pathPicturesReady())) {
        // It changed while patterns were drawn. That takes a while, so quick previews fill the time.
        return false
      }
      if (this.path || this.disposed) return true
      const path = this.makePath({ ...this.renderSettings, samples: LIVE_SAMPLES }, undefined, undefined, LIVE_SIZES[this.liveSize])
      path.settings.live = true
      try {
        while (!path.done) if (!(await path.trace(LIVE_LIMIT))) return !!this.path
        // Someone needed the finished picture meanwhile, or the core gave up and the old engine took over.
        if (this.disposed || this.path || !this.stale) return true
        if (!path.byCore) return false
        this.drawInto(this.layer.ctx, 0, path)
      } finally {
        path.dispose()
      }
      this.layer.touch()
      editor.layerPixelsChanged()
      const ms = performance.now() - start
      this.followed = { shown: this.followed.shown + 1, ms }
      if (ms > LIVE_LIMIT * (this.liveSize ? 1 : 1.5)) {
        // The very first picture sends the whole scene; one slow picture is not a slow scene.
        if (this.liveSlow++ && this.liveSize) this.liveSize--
        else if (this.liveSlow > 2) {
          this.liveSlow = 0
          this.liveAgain = performance.now() + 4000
          return false
        }
      } else {
        this.liveSlow = 0
        const next = LIVE_SIZES[this.liveSize + 1]
        // About half of the time goes with the pixels, the rest is the same for every size.
        if (next && ms * (next / LIVE_SIZES[this.liveSize]) < LIVE_GOAL) this.liveSize++
      }
      if (this.liveDue && this.drawn !== drawn && !this.canGoLive()) return false
      await nextFrame()
    }
    return true
  }
  private liveSlow = 0

  /**
   * Renders into the layer canvas. A high-quality scene shows a quick preview
   * at once, so dragging stays smooth, and the full render follows as soon as
   * the scene has been left alone for a moment (or when the picture is needed:
   * see settle).
   */
  render(): void {
    if (this.viewer) this.requestRender()
    else this.renderNow()
  }

  private renderNow(): void {
    if (this.disposed) return
    if (this.frame) {
      cancelAnimationFrame(this.frame)
      this.frame = 0
    }
    // Whatever changed, a path-traced picture in progress no longer shows the scene.
    this.stopPath()
    this.drawn++
    this.drawInto(this.layer.ctx, 0)
    this.layer.touch()
    editor.layerPixelsChanged()
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = null
    this.stale = this.renderSettings.quality !== 'standard' && this.objects.length > 0
    if (this.objects.length) warmSoon()
    if (this.stale && !this.viewer) this.settleTimer = window.setTimeout(() => this.settle(true), SETTLE_DELAY)
  }

  /**
   * Finishes a pending high-quality or path-traced render now. Exports and
   * saves call this, so they never get a preview. `progressive` (the pause
   * after an edit) lets a path-traced render refine over the next frames
   * instead of holding up the app.
   */
  settle(progressive = false): void {
    // Raised detail comes first: a pause waits for it (its arrival draws again), anyone else needs it now.
    if (progressive && (this.raised.pending() || paintPending() || this.patterns.waiting)) return
    if (!progressive && !this.disposed) this.finishShapes()
    // A change whose frame hasn't been drawn yet: draw it now, or the picture is a step behind.
    if ((this.frame || (!progressive && this.patterns.waiting)) && !this.disposed) {
      this.exactly = !progressive && this.renderSettings.quality === 'standard'
      try {
        this.renderNow()
      } finally {
        this.exactly = false
      }
    }
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = null
    if (!this.stale || this.disposed) return
    if (this.renderSettings.quality === 'path' && this.canPath()) {
      // A still render (render_3d) holds the path tracer; refine this layer after it.
      if (stillBusy) {
        this.settleTimer = window.setTimeout(() => this.settle(progressive), 400)
        return
      }
      if (progressive) {
        void this.refine().catch((err) => this.renderFailed(err))
        return
      }
      if (contextLost()) return
      const path = this.path ?? this.startPath()
      path.finish()
      this.showPath(path)
      return
    }
    if (progressive) {
      void this.refine().catch((err) => this.renderFailed(err))
      return
    }
    this.fine++
    this.stale = false
    this.drawInto(this.layer.ctx, this.renderSettings.samples)
    this.layer.touch()
    editor.layerPixelsChanged()
  }

  /**
   * The same for callers that can wait: the window goes on answering while the
   * picture is finished. Rejects when it can't be (the graphics card was reset twice).
   */
  async settled(): Promise<void> {
    if (this.frame && !this.disposed) this.renderNow()
    while (this.patterns.waiting && !this.disposed) {
      await this.patternsReady()
      if (!this.disposed) this.renderNow()
    }
    if (!this.stale || this.disposed) {
      await this.polishing
      return
    }
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = null
    awaited++
    this.awaited++
    try {
      await retryAfterReset(async () => {
        while (this.stale && !this.disposed) {
          if (this.frame) this.renderNow()
          await this.refine()
        }
        // The last sample is in, but the grain is taken out after it.
        await this.polishing
      })
    } finally {
      awaited--
      this.awaited--
    }
  }

  private awaited = 0
  /** The clean-up of a path-traced preview that has just finished. */
  private polishing: Promise<void> | null = null
  private refining: Promise<void> | null = null
  /** Counts the pictures started, so one that was overtaken stops. */
  private fine = 0

  /** Finishes the preview in the background, unless the scene changes first (then the usual pause starts it again). */
  private refine(): Promise<void> {
    this.refining ??= (this.renderSettings.quality === 'path' && this.canPath() ? this.refinePath() : this.refineHq()).finally(() => (this.refining = null))
    return this.refining
  }

  private async refineHq(): Promise<void> {
    const drawn = this.drawn, fine = ++this.fine
    if (await this.drawFine(this.layer.ctx, this.renderSettings, () => this.drawn === drawn && !this.frame && this.fine === fine && !this.disposed)) {
      this.stale = false
      this.layer.touch()
      editor.layerPixelsChanged()
    }
  }

  /**
   * A high-quality picture into `ctx`, drawn a slice at a time. Resolves false
   * when `going` said to stop.
   */
  private async drawFine(ctx: CanvasRenderingContext2D, s: RenderSettings, going: () => boolean): Promise<boolean> {
    const r = getRenderer()
    if (!r) throw new ContextLostError()
    const saved = this.renderSettings
    let job: HqRender | null = null
    this.renderSettings = s
    try {
      if (this.smoke.any(this.objects)) this.smoke.prepare(this.smokeFrame(r))
      this.surroundings(r)
      const { rw, rh } = this.renderSize()
      job = HqRender.start(r, this.rig(), rw, rh, s, s.samples, () => this.surroundings(r))
    } finally {
      this.renderSettings = saved
    }
    try {
      if (job && !(await this.patternsReady(() => job!.warm(), going))) return false
      if (job && !(await job.run(going))) return false
      this.renderSettings = s
      try {
        this.drawInto(ctx, s.samples, undefined, job ?? undefined)
      } finally {
        this.renderSettings = saved
      }
      gpuGate(r).alive()
      return true
    } finally {
      job?.dispose()
    }
  }

  /** A preview that couldn't be finished: the quick one stays. */
  private renderFailed(err: unknown): void {
    if (!(err instanceof ContextLostError)) console.warn('[3d] the picture could not be finished:', (err as Error).message)
  }

  /** The graphics card is back after a reset: everything that lived on it is drawn again. */
  private readonly redraw = onContext('back', () => {
    this.smoke.reset()
    // The path tracer's materials hold pictures drawn on the card: they are made anew when they are next needed.
    for (const e of this.meshes.values()) {
      materialsOf(e.pathMat).forEach(disposeMaterial)
      e.pathMat = undefined
      e.pathPx = undefined
      for (const d of e.graph?.looks.values() ?? []) {
        if (d.path) disposeMaterial(d.path)
        d.path = undefined
        d.px = undefined
      }
    }
    this.requestRender()
  })

  // ── Path tracing ────────────────────────────────────────────────────────

  private path: PathRender | null = null
  private pathShown = 0
  private pathListeners = new Set<() => void>()

  /** Whether path tracing works on this machine. */
  canTrace(): boolean {
    return this.canPath()
  }

  /** Whether the path tracer can run here (it needs float render targets). */
  private canPath(): boolean {
    const r = getRenderer()
    return !!r && pathSupported(r)
  }

  /** How far the path-traced render has got, or null when none is running or due. */
  pathProgress(): { samples: number; target: number; waiting: boolean } | null {
    if (this.renderSettings.quality !== 'path') return null
    if (!this.path) return this.stale ? { samples: 0, target: this.renderSettings.samples, waiting: false } : null
    return { samples: this.path.samples, target: this.path.target, waiting: this.path.waiting }
  }

  /** Calls `fn` whenever the path-traced picture advances. Returns the unsubscribe. */
  onPathProgress(fn: () => void): () => void {
    this.pathListeners.add(fn)
    return () => this.pathListeners.delete(fn)
  }

  private startPath(): PathRender {
    this.stopPath()
    this.path = this.makePath(this.renderSettings)
    this.path.settings.soft = true
    this.pathShown = 0
    return this.path
  }

  private makePath(s: RenderSettings, region?: DocBox, rigFn: () => PathRig = () => this.pathRig(), scale = 1): PathRender {
    const r = getRenderer()!
    const { rw, rh } = this.renderSize()
    // Very large canvases trace at a size the GPU gets through in reasonable time, then scale up.
    const all = Math.min(1, PATH_MAX_SIZE / Math.max(rw, rh)), k = all * scale
    return new PathRender(
      r,
      rigFn,
      {
        samples: s.samples, bounces: s.bounces ?? 6, denoise: s.denoise !== false,
        exposure: presetByName(this.lighting.preset).exposure * 2 ** s.exposure * this.pathExposureMatch(),
        view: s.view, bloom: s.bloom, bloomRadius: s.bloomRadius,
        ...(region ? { region: this.regionFraction(region) } : {}),
        ...(scale === 1 ? {} : { sharpFor: { w: Math.max(1, Math.round(rw * all)), h: Math.max(1, Math.round(rh * all)) } })
      },
      Math.max(1, Math.round(rw * k)),
      Math.max(1, Math.round(rh * k))
    )
  }

  private stopPath(): void {
    this.path?.dispose()
    this.path = null
  }

  /** Lets the path-traced picture refine on the canvas until it is done. */
  private async refinePath(): Promise<void> {
    while (this.stale && !this.disposed) {
      // A layer that was deleted, or whose canvas was replaced, only waits for an undo.
      const gone = !this.awaited && !editor.layers.includes(this.layer)
      const behind = gone || ((document.hidden || held) && !this.awaited)
      if (stillBusy || (awaited && !this.awaited) || behind) {
        // A still render, or a picture someone waits for, needs the tracers; and nobody sees a hidden window.
        if (!behind || gone) this.stopPath()
        await pause(gone ? 1000 : 200)
        continue
      }
      await this.readyPanorama()
      if (!this.path && !(await this.pathPicturesReady())) {
        // The scene changed meanwhile: as below.
        if (this.awaited) continue
        return
      }
      const path = this.path ?? this.startPath()
      const ok = await path.trace(path.samples < 8 ? 20 : 60, true)
      if (this.path !== path) {
        // The scene changed: start again after the usual pause, or at once when someone is waiting.
        if (this.awaited) continue
        return
      }
      if (!ok) {
        // Another layer's picture has the tracers.
        await pause(60)
        continue
      }
      if (path.done && path.softly && !path.polished) {
        // What is on the canvas is clean; the last picture replaces it once it is, too.
        await path.polish()
        if (this.path !== path) {
          if (this.awaited) continue
          return
        }
      }
      const n = path.shown
      // Redrawing every time costs as much as a sample; early on show often, later every few samples.
      if (path.done || (n > this.pathShown && (n < 8 || n - this.pathShown >= Math.max(4, n / 8)))) this.showPath(path)
      for (const fn of this.pathListeners) fn()
    }
  }

  /** Traces a still to its last sample. */
  private async traceAll(path: PathRender, opts: { signal?: AbortSignal; progress?: (done: number) => void }): Promise<void> {
    while (!path.done) {
      if (opts.signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
      if (!(await path.trace(60)) && !path.done) await pause(30)
      opts.progress?.(path.samples / path.target)
    }
  }

  /** Copies the path-traced picture so far into the layer. */
  private showPath(path: PathRender): void {
    const ctx = this.layer.ctx
    this.drawInto(ctx, 0, path)
    this.pathShown = path.shown
    if (path.done) this.stale = false
    this.layer.touch()
    editor.layerPixelsChanged()
    for (const fn of this.pathListeners) fn()
    // Once the last sample is in, the native core denoises it properly; show that when it is back.
    if (path.done && !path.polished) {
      const job: Promise<void> = path.polish().then((ok) => {
        if (ok && this.path === path && !this.disposed) this.showPath(path)
      }).catch(() => {}).finally(() => {
        if (this.polishing === job) this.polishing = null
      })
      this.polishing = job
    }
  }

  /**
   * What an object's path tracer material still needs: its specs and the size
   * its patterns have to be drawn at to look sharp in this view. Null when the
   * one it has will do.
   */
  private pathWish(o: ObjectData, e: MeshEntry): { specs: MaterialSpec[]; px?: number } | null {
    if (e.pathMat && !e.pathPx) return null
    const specs = this.paintedSpecs(o, e.plain ?? e.mesh.geometry, e.geoKey, this.lookKeys(o, e.geoKey, e.relief).pKey, e.relief, true)
    const pictures = specs.reduce((n, s) => n + pathPictures(s), 0)
    if (!pictures) return e.pathMat ? null : { specs }
    const { rw, rh } = this.renderSize()
    const px = textureSizeFor({ geometry: e.mesh.geometry, matrixWorld: e.mesh.matrixWorld }, { camera: this.camera, width: rw, height: rh }, pictures)
    return e.pathMat && px <= e.pathPx! ? null : { specs, px }
  }

  /** Gives an object its path tracer material, or a new one when its patterns have to be finer. */
  private dressPath(o: ObjectData, e: MeshEntry): void {
    const wish = this.pathWish(o, e)
    if (!wish) return
    const made = wish.specs.map((s) => makePathMaterial(s, wish.px))
    materialsOf(e.pathMat).forEach(disposeMaterial)
    e.pathMat = made.length === 1 ? made[0] : made
    e.pathPx = wish.px
  }

  /** Draws the pictures the path tracer reads patterns from, in short bursts. False when the scene changed meanwhile. */
  private async pathPicturesReady(): Promise<boolean> {
    // A change not drawn yet counts as drawn from here on, or this would wait for a frame a hidden window never gets.
    const changed = (): boolean => this.drawn !== drawn || (!!this.frame && this.frame !== WAITS)
    if (this.frame && this.frame !== WAITS) this.renderNow()
    this.scene.updateMatrixWorld(true)
    const drawn = this.drawn
    for (const o of this.objects) {
      const e = this.meshes.get(o.id)
      const wish = e && shownInTree(e.mesh) && this.pathWish(o, e)
      if (!wish || !wish.px) continue
      for (const s of wish.specs) {
        await preparePathMaterial(s, wish.px)
        if (changed() || this.disposed) return this.disposed
      }
      // At once, so the pictures are held on to.
      this.dressPath(o, e)
    }
    for (const e of this.meshes.values()) for (const x of e.graph?.extras ?? []) {
      const wish = x.own && shownInTree(e.mesh) ? this.lookWish(x.own, x) : null
      if (!wish?.px) continue
      await preparePathMaterial(x.own!.spec, wish.px)
      if (changed() || this.disposed) return this.disposed
      this.dressLook(x.own!, x)
    }
    return true
  }

  /** The scene as the path tracer takes it. */
  /** How far off the studio's lights hang: a ball round what is shown, not counting its floor. */
  private room(): Room {
    const near = studioNear(this.lighting.hdri?.path)
    if (!near) return NO_ROOM
    const box = new Box3()
    for (const o of this.objects) {
      const mesh = o.name === FLOOR_NAME ? undefined : this.meshes.get(o.id)?.mesh
      if (mesh && shownInTree(mesh)) box.expandByObject(mesh)
    }
    if (box.isEmpty()) return NO_ROOM
    const s = box.getBoundingSphere(new Sphere())
    return [s.center.x, s.center.y, s.center.z, Math.max(1, s.radius) * near]
  }

  /** The opening as the tracer takes it. `blur` is what a far-off point spreads to, as a share of the picture's height. */
  private lensNow(): PathRig['lens'] {
    if (!this.aperture || !(this.aperture.blur > 0)) return undefined
    const { blur, at } = this.aperture, cam = this.camera
    cam.updateMatrixWorld(true)
    const eye = new Vector3().setFromMatrixPosition(cam.matrixWorld), ahead = cam.getWorldDirection(new Vector3())
    const focus = Math.max(1, this.docToWorld(at.x, at.y, at.z).sub(eye).dot(ahead))
    // The height of what is in the frame at that distance.
    const high = (2 * focus * Math.tan((cam.fov * DEG) / 2)) / Math.max(1e-6, cam.zoom)
    return { radius: (blur * high) / 2, focus }
  }

  /** The size a graph's piece needs its patterns at, if it has any and they aren't there yet. */
  private lookWish(d: Dressed, at: Extra): { px?: number } | null {
    if (d.path && !d.px) return null
    const pictures = pathPictures(d.spec)
    if (!pictures) return d.path ? null : {}
    const { rw, rh } = this.renderSize(), world = at.part.copies ? nearestCopy(at.part.copies, at.mesh.matrixWorld, this.camera) : at.mesh.matrixWorld
    const px = textureSizeFor({ geometry: at.part.geometry, matrixWorld: world }, { camera: this.camera, width: rw, height: rh }, pictures)
    return d.path && px <= d.px! ? null : { px }
  }

  private dressLook(d: Dressed, at: Extra): void {
    const wish = this.lookWish(d, at)
    if (!wish) return
    if (d.path) disposeMaterial(d.path)
    d.path = makePathMaterial(d.spec, wish.px)
    d.px = wish.px
  }

  /** What a graph made besides the object's own mesh, for the path tracer. */
  private graphRig(o: ObjectData, e: MeshEntry, meshes: PathRig['meshes']): void {
    for (const x of e.graph?.extras ?? []) {
      if (x.own) {
        this.dressLook(x.own, x)
        const ws = x.mesh.getWorldScale(new Vector3())
        fitGlass(x.own.path!, x.own.spec, glassSize({ w: ws.x * o.size.w, h: ws.y * o.size.h, d: ws.z * o.size.d }), x.mesh.matrixWorld)
      }
      meshes.push({ mesh: x.mesh, material: x.own?.path ?? (materialsOf(e.pathMat)[0] as MeshPhysicalMaterial), copies: x.part.copies, tints: x.part.tints })
    }
  }

  private pathRig(free?: PerspectiveCamera): PathRig {
    const meshes: PathRig['meshes'] = []
    this.scene.updateMatrixWorld(true)
    for (const o of this.objects) {
      const e = this.meshes.get(o.id)
      if (!e || !shownInTree(e.mesh)) continue
      this.dressPath(o, e)
      if (!e.pathMat) continue
      this.graphRig(o, e, meshes)
      if (e.graph && !e.mesh.geometry.getAttribute('position').count) continue
      // Glass follows the object's size as drawn now (resizes, groups, a keyframed pose): see resolveMaterial.
      // Read off the mesh, whose world scale is its size times its groups' scale, posed or not.
      const ws = e.mesh.getWorldScale(new Vector3())
      for (const m of materialsOf(e.pathMat)) fitGlass(m, o, glassSize({ w: ws.x, h: ws.y, d: ws.z }), e.mesh.matrixWorld)
      if (!Array.isArray(e.pathMat)) {
        meshes.push({ mesh: e.mesh, material: e.pathMat })
        continue
      }
      // The tracer takes one material per mesh: each texture tile goes in as a mesh of its own.
      for (const [i, p] of this.tilePieces(o, e).entries()) {
        const piece = new Mesh(p.geometry)
        piece.matrixAutoUpdate = false
        piece.matrix.copy(e.mesh.matrixWorld)
        piece.matrixWorld.copy(e.mesh.matrixWorld)
        meshes.push({ mesh: piece, material: tileMaterial(e.pathMat, p.tile), whole: i ? null : e.mesh })
      }
    }
    const box = new Box3()
    // Once for an object and its copies, which are its children.
    for (const { mesh } of meshes) if (!meshes.some((m) => m.mesh === mesh.parent)) box.expandByObject(mesh)
    const sphere = box.isEmpty() ? new Sphere(new Vector3(), Math.max(this.width, this.height) / 2) : box.getBoundingSphere(new Sphere())
    const soft = Math.max(0, Math.min(30, this.renderSettings.softness)) * DEG
    const lights: PathLight[] = [
      { light: this.key, kind: 'far', spread: soft },
      // The fill is broad by nature: wider than the key, never hard.
      { light: this.fill, kind: 'far', spread: Math.max(soft * 2.5, 12 * DEG) },
      { light: this.rim, kind: 'far', spread: soft }
    ]
    for (const l of this.lights) {
      const e = this.lightNodes.get(l.id)
      if (!e || !e.light.visible) continue
      lights.push({ light: e.light, kind: l.kind, spread: l.kind === 'sun' ? l.radius * DEG : l.radius })
    }
    for (const light of this.smoke.lights()) if (light.intensity > 0) lights.push({ light, kind: 'point', spread: 20 })
    const hdri = this.lighting.hdri
    const maps = hdri ? getHdri(hdri.path) : null
    const preset = presetByName(this.lighting.preset)
    const kind = preset.envKind ?? 'room'
    const panorama = maps ? maps.map : (this.panoramas.get(kind) ?? null)
    if (!maps && !panorama) {
      // The panorama is made once per studio; the render picks it up when it is ready.
      void getEnvironmentPanorama(kind).then((t) => {
        if (!t || this.disposed) return
        this.panoramas.set(kind, t)
        if (this.renderSettings.quality === 'path') this.render()
        // Cut short by a reset: the redraw after it asks again.
      }).catch(() => {})
    }
    return {
      camera: free ?? this.camera,
      meshes,
      lights,
      environment: panorama,
      envRotation: this.scene.environmentRotation.clone(),
      envIntensity: this.scene.environmentIntensity,
      room: this.room(),
      lens: free ? undefined : this.lensNow(),
      floor: !free && this.lighting.shadows && this.shadowPlane.visible ? this.shadowPlane : null,
      groundOpacity: Math.min(1, this.shadowPlane.material.opacity * PATH_GROUND),
      centre: sphere.center.clone(),
      radius: Math.max(8, sphere.radius)
    }
  }

  /**
   * The camera, lights, surroundings and shadow floor as plain numbers in
   * world pixels (y up, z toward the viewer), for a render outside sxpaint.
   */
  /** renderRig, once the studio panorama has been made (it is made on first use). */
  async renderRigReady(): Promise<RenderRigData> {
    const kind = presetByName(this.lighting.preset).envKind ?? 'room'
    if (!this.lighting.hdri && !this.panoramas.get(kind)) {
      const t = await getEnvironmentPanorama(kind)
      if (t && !this.disposed) this.panoramas.set(kind, t)
    }
    return this.renderRig()
  }

  renderRig(): RenderRigData {
    const rig = this.pathRig()
    const cam = this.camera
    cam.updateMatrixWorld(true)
    const yfov = 2 * Math.atan(Math.tan((cam.fov * DEG) / 2) / Math.max(1e-6, cam.zoom))
    const lights: RenderRigData['lights'] = []
    const pos = new Vector3(), tgt = new Vector3()
    for (const l of rig.lights) {
      const src = l.light as Light & { target?: Object3D; angle?: number; penumbra?: number; decay?: number; width?: number; height?: number }
      if (!src.visible || src.intensity <= 0) continue
      src.updateWorldMatrix(true, true)
      src.target?.updateWorldMatrix(true, true)
      pos.setFromMatrixPosition(src.matrixWorld)
      if (src.target) tgt.setFromMatrixPosition(src.target.matrixWorld)
      else tgt.copy(rig.centre)
      const c = src.color
      const base = { color: [c.r, c.g, c.b] as [number, number, number], intensity: src.intensity, position: pos.toArray() as [number, number, number], target: tgt.toArray() as [number, number, number] }
      if ((src as DirectionalLight).isDirectionalLight) lights.push({ ...base, type: 'sun', spread: l.spread })
      else if ((src as SpotLight).isSpotLight) lights.push({ ...base, type: 'spot', angle: src.angle ?? 0.5, blend: src.penumbra ?? 0, spread: l.spread })
      else if ((src as RectAreaLight).isRectAreaLight) lights.push({ ...base, type: 'area', width: src.width ?? 100, height: src.height ?? 100 })
      else lights.push({ ...base, type: 'point', spread: l.spread })
    }
    const preset = presetByName(this.lighting.preset)
    const sky = new Color(preset.skyColor), ground = new Color(preset.groundColor)
    const world = sky.clone().lerp(ground, 0.35)
    return {
      width: this.width,
      height: this.height,
      camera: { matrix: cam.matrixWorld.toArray(), yfov, near: cam.near, far: cam.far },
      lights,
      world: {
        color: [world.r, world.g, world.b],
        strength: rig.envIntensity,
        rotation: [rig.envRotation.x, rig.envRotation.y, rig.envRotation.z],
        ...(this.lighting.hdri && !isStudio(this.lighting.hdri.path) ? { hdri: this.lighting.hdri.path } : {})
      },
      environment: rig.environment,
      floor: rig.floor ? { z: rig.floor.position.z, size: Math.max(this.width, this.height) * 4, opacity: rig.groundOpacity } : null
    }
  }

  private panoramas = new Map<string, Texture>()

  /** Makes the studio surroundings' panorama now, so a still never traces without them. */
  async readyPanorama(): Promise<void> {
    if (this.lighting.hdri) return
    const kind = presetByName(this.lighting.preset).envKind ?? 'room'
    if (this.panoramas.has(kind)) return
    const t = await getEnvironmentPanorama(kind)
    if (!t || this.panoramas.has(kind)) return
    this.panoramas.set(kind, t)
    // A path-traced preview started before the panorama was ready traces without it; start it over.
    this.stopPath()
  }

  /** Asks for the pending high-quality or path-traced render after the usual pause. */
  private requestSettle(): void {
    if (this.viewer) return
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = window.setTimeout(() => this.settle(true), SETTLE_DELAY)
  }

  // ── Stills and passes (render_3d) ─────────────────────────────────────

  /**
   * Renders the scene as it is now into a new canvas the layer's size, with
   * `settings` in place of the layer's own for this picture only. A
   * path-traced still refines over frames; `progress` hears how far it is.
   */
  renderStill(
    settings: Partial<RenderSettings>,
    opts: { region?: DocBox; signal?: AbortSignal; progress?: (done: number) => void; shadowOnly?: boolean } = {}
  ): Promise<HTMLCanvasElement> {
    return retryAfterReset(() => this.stillOnce(settings, opts))
  }

  private async stillOnce(
    settings: Partial<RenderSettings>,
    opts: { region?: DocBox; signal?: AbortSignal; progress?: (done: number) => void; shadowOnly?: boolean }
  ): Promise<HTMLCanvasElement> {
    const out = document.createElement('canvas')
    out.width = this.small?.rw ?? this.layer.width
    out.height = this.small?.rh ?? this.layer.height
    const ctx = out.getContext('2d')!
    const s = cleanRender({ ...this.renderSettings, ...settings }, this.renderSettings)
    await this.shapesReady()
    if (s.quality === 'path' && this.canPath()) {
      await this.readyPanorama()
      while (!(await this.pathPicturesReady())) if (opts.signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
      // Its own tracer, held until done: the layer's live preview waits (see settle).
      this.stopPath()
      stillBusy++
      // shadowOnly: the objects turn invisible but still block light, leaving their shadow on the canvas.
      const ghosts: MeshPhysicalMaterial[] = []
      const rigFn = opts.shadowOnly
        ? (): PathRig => {
            const rig = this.pathRig()
            return {
              ...rig,
              meshes: rig.meshes.map(({ mesh, material, whole }) => {
                const m = material.clone() as MeshPhysicalMaterial & { matte: boolean }
                m.matte = true
                m.userData = material.userData // a clone's own copy went through JSON: its colours are numbers there
                ghosts.push(m)
                return { mesh, material: m, whole }
              })
            }
          }
        : undefined
      const path = this.makePath(s, opts.region, rigFn)
      try {
        await this.traceAll(path, opts)
        await path.polish()
        this.drawInto(ctx, 0, path)
        // A reset in the last moment leaves nothing to copy: that is no picture.
        if (!path.done || contextLost()) throw new ContextLostError()
      } finally {
        path.dispose()
        for (const m of ghosts) m.dispose()
        stillBusy--
        if (this.stale) this.requestSettle()
      }
    } else {
      if (s.quality !== 'standard') {
        // A slice at a time. An edit meanwhile would mix two scenes, so it starts over on the new one.
        for (let tries = 0; tries < 3; tries++) {
          if (this.frame) this.renderNow()
          const drawn = this.drawn
          if (await this.drawFine(ctx, s, () => this.drawn === drawn && !this.frame && !opts.signal?.aborted)) {
            if (opts.region) clipTo(out, opts.region)
            return out
          }
          if (opts.signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
        }
      }
      // Quick, or changing all the time (playback): drawn at once, so the swapped settings are never seen by anything else.
      if (s.quality === 'standard') await this.patternsReady(() => getRenderer()?.compile(this.scene, this.camera))
      if (contextLost()) throw new ContextLostError()
      const saved = this.renderSettings
      this.renderSettings = s
      this.exactly = true
      try {
        this.drawInto(ctx, s.quality === 'standard' ? 0 : s.samples)
      } finally {
        this.renderSettings = saved
        this.exactly = false
      }
    }
    if (opts.region) clipTo(out, opts.region)
    return out
  }

  /**
   * A picture `width` pixels wide through another view, for this picture only:
   * the layer, its cameras and its view stay as they are.
   */
  async renderView(view: ViewState, settings: Partial<RenderSettings>, width: number, opts: { signal?: AbortSignal; progress?: (done: number) => void; /** Path-traced only. */ lens?: { blur: number; at: Vec3 } } = {}): Promise<HTMLCanvasElement> {
    const was = this.posedView
    this.aperture = opts.lens ?? null
    this.posedView = cleanView(view)
    this.small = { rw: Math.max(1, Math.round(width)), rh: Math.max(1, Math.round((width * this.height) / this.width)) }
    try {
      this.updateCamera()
      this.syncLights()
      return await this.renderStill(settings, opts)
    } finally {
      this.small = null
      this.aperture = null
      this.posedView = was
      this.updateCamera()
      this.syncLights()
      this.requestRender()
    }
  }

  /** Renders a pass that shows the scene's geometry rather than its light. See RenderPass. */
  renderAux(kind: AuxPass, opts: { ids?: string[]; region?: DocBox } = {}): { canvas: HTMLCanvasElement; legend?: Record<string, string> } {
    const out = document.createElement('canvas')
    out.width = this.layer.width
    out.height = this.layer.height
    const ctx = out.getContext('2d')!
    const r = getRenderer()
    if (!r) return { canvas: out }
    this.finishShapes()
    const { rw, rh } = this.renderSize()
    if (r.getSize(new Vector2()).x !== rw || r.getSize(new Vector2()).y !== rh) r.setSize(rw, rh, false)
    this.root.updateMatrixWorld(true)
    this.syncAreaShadows()
    setAreaShadows(this.areaProxies.length > 0)
    const entries = this.objects.map((o) => ({ o, e: this.meshes.get(o.id) })).filter((x): x is { o: ObjectData; e: MeshEntry } => !!x.e)
    const swapped: [Mesh, Material | Material[]][] = []
    const made: Material[] = []
    const swap = (mesh: Mesh, m: Material): void => {
      // Pieces of a graph with a material of their own, too; the others follow the mesh.
      const own = this.meshes.get(mesh.userData.objectId as string)?.graph?.extras.filter((x) => x.own).map((x) => x.mesh) ?? []
      for (const x of [mesh, ...own]) {
        swapped.push([x, x.material])
        x.material = withHoles(x.material, m, made, kind === 'alpha' || kind === 'shadow')
      }
    }
    // The holes of see-through patterns are pictures, which may not be drawn yet.
    this.patterns.late(r, entries.map(({ e }) => e).filter((e) => materialsOf(e.mesh.material).some((m) => (m as MeshPhysicalMaterial).alphaMap)), true, () => {})
    const plane = this.shadowPlane.visible
    const lamps = this.lamps.visible
    const environment = this.scene.environment
    const toneMapping = r.toneMapping
    const legend: Record<string, string> = {}
    const box = new Box3()
    for (const { e } of entries) if (shownInTree(e.mesh)) box.expandByObject(e.mesh)
    try {
      this.shadowPlane.visible = kind === 'shadow' && this.lighting.shadows
      this.scene.environment = null
      r.toneMapping = NoToneMapping
      if (kind === 'depth' || kind === 'normal') {
        const sphere = box.isEmpty() ? new Sphere(new Vector3(), 1) : box.getBoundingSphere(new Sphere())
        const dist = this.camera.position.distanceTo(sphere.center)
        const mat = kind === 'depth' ? depthMaterial(Math.max(0.01, dist - sphere.radius), dist + sphere.radius) : normalMaterial()
        made.push(mat)
        for (const { e } of entries) swap(e.mesh, mat)
      } else if (kind === 'zebra') {
        const mat = zebraMaterial(), hide = new MeshBasicMaterial({ colorWrite: false })
        made.push(mat, hide)
        for (const { o, e } of entries) swap(e.mesh, !opts.ids || opts.ids.includes(o.id) ? mat : hide)
      } else if (kind === 'id' || kind === 'material') {
        const colours = new Map<string, MeshBasicMaterial>()
        entries.forEach(({ o, e }) => {
          const key = kind === 'id' ? o.id : materialKey(o)
          let mat = colours.get(key)
          if (!mat) {
            const hex = idColour(colours.size)
            mat = new MeshBasicMaterial({ color: new Color(hex), toneMapped: false })
            colours.set(key, mat)
            made.push(mat)
          }
          if (kind === 'id') legend[o.id] = '#' + mat.color.getHexString()
          else legend[o.id] = '#' + mat.color.getHexString()
          swap(e.mesh, mat)
        })
      } else if (kind === 'mask') {
        const want = new Set<string>()
        for (const id of opts.ids ?? []) {
          if (this.getObject(id)) want.add(id)
          else for (const d of this.descendants(id)) want.add(d)
        }
        const on = new MeshBasicMaterial({ color: 0xffffff, toneMapped: false })
        // Other objects still hide the masked ones where they are in front.
        const hide = new MeshBasicMaterial({ colorWrite: false })
        made.push(on, hide)
        for (const { o, e } of entries) swap(e.mesh, want.has(o.id) ? on : hide)
      } else if (kind === 'shadow') {
        // Invisible objects that still cast: only the shadow on the canvas is drawn.
        const ghost = new MeshBasicMaterial({ colorWrite: false, depthWrite: false })
        made.push(ghost)
        // Shadow maps come from the meshes' depth, so ghosts still cast.
        for (const { e } of entries) swap(e.mesh, ghost)
      } else if (kind === 'alpha') {
        const on = new MeshBasicMaterial({ color: 0xffffff, toneMapped: false })
        made.push(on)
        for (const { e } of entries) swap(e.mesh, on)
      }
      r.setRenderTarget(null)
      r.setClearColor(0x000000, 0)
      r.clear()
      r.render(this.scene, this.camera)
      ctx.drawImage(r.domElement, 0, 0, rw, rh, 0, 0, out.width, out.height)
    } finally {
      for (const [mesh, m] of swapped.reverse()) mesh.material = m
      for (const m of made) m.dispose()
      this.shadowPlane.visible = plane
      this.lamps.visible = lamps
      this.scene.environment = environment
      r.toneMapping = toneMapping
    }
    if (kind === 'alpha') {
      // A matte: white where the objects cover, black elsewhere, fully opaque.
      const flat = document.createElement('canvas')
      flat.width = out.width
      flat.height = out.height
      const f = flat.getContext('2d')!
      f.fillStyle = '#000000'
      f.fillRect(0, 0, flat.width, flat.height)
      f.drawImage(out, 0, 0)
      if (opts.region) clipTo(flat, opts.region)
      return { canvas: flat }
    }
    if (opts.region) clipTo(out, opts.region)
    return { canvas: out, ...(kind === 'id' || kind === 'material' ? { legend } : {}) }
  }

  /** Ambient occlusion, path traced: how much of the surroundings each point can see, white open to black enclosed. */
  renderAo(samples: number, opts: { region?: DocBox; signal?: AbortSignal; progress?: (done: number) => void } = {}): Promise<HTMLCanvasElement> {
    return retryAfterReset(() => this.aoOnce(samples, opts))
  }

  private async aoOnce(samples: number, opts: { region?: DocBox; signal?: AbortSignal; progress?: (done: number) => void }): Promise<HTMLCanvasElement> {
    const out = document.createElement('canvas')
    out.width = this.layer.width
    out.height = this.layer.height
    const r = getRenderer()
    if (!r || !this.canPath()) return out
    await this.shapesReady()
    this.stopPath()
    const { rw, rh } = this.renderSize()
    const k = Math.min(1, PATH_MAX_SIZE / Math.max(rw, rh))
    const white = new MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 }) as unknown as MeshPhysicalMaterial
    const whites: Material[] = [white]
    const region = opts.region ? this.regionFraction(opts.region) : undefined
    const path = new PathRender(
      r,
      () => {
        const rig = this.pathRig()
        return { ...rig, meshes: rig.meshes.map((m) => ({ ...m, material: withHoles(m.material, white, whites, true) as MeshPhysicalMaterial })), lights: [], environment: whitePanorama(), envIntensity: 1, envRotation: new Euler(), floor: null }
      },
      { samples, bounces: 1, denoise: true, exposure: 1, view: 'standard', bloom: 0, bloomRadius: 0, region },
      Math.max(1, Math.round(rw * k)),
      Math.max(1, Math.round(rh * k))
    )
    stillBusy++
    try {
      await this.traceAll(path, opts)
      await path.polish()
      if (r.getSize(new Vector2()).x !== rw || r.getSize(new Vector2()).y !== rh) r.setSize(rw, rh, false)
      path.draw(rw, rh)
      out.getContext('2d')!.drawImage(r.domElement, 0, 0, rw, rh, 0, 0, out.width, out.height)
      if (!path.done || contextLost()) throw new ContextLostError()
      normaliseAo(out)
    } finally {
      path.dispose()
      for (const m of whites) m.dispose()
      stillBusy--
      if (this.stale) this.requestSettle()
    }
    if (opts.region) clipTo(out, opts.region)
    return out
  }

  /**
   * Runs `fn` with some objects' looks changed for the moment (a colour
   * variant), then puts them back. Nothing is recorded in history.
   */
  async withLooks<T>(changes: Map<string, Partial<ObjectData>>, fn: () => Promise<T>): Promise<T> {
    const before = this.objects
    this.objects = this.objects.map((o) => {
      const c = changes.get(o.id)
      return c ? { ...copyObject(o), ...c } : o
    })
    this.syncAll()
    try {
      await this.shapesReady()
      return await fn()
    } finally {
      this.objects = before
      this.syncAll()
      this.render()
    }
  }

  /** A region in document pixels as fractions of the frame. */
  private regionFraction(b: DocBox): { x: number; y: number; w: number; h: number } {
    const x = Math.max(0, Math.min(1, b.x / this.width)), y = Math.max(0, Math.min(1, b.y / this.height))
    return { x, y, w: Math.max(0.001, Math.min(1 - x, b.w / this.width)), h: Math.max(0.001, Math.min(1 - y, b.h / this.height)) }
  }

  /**
   * The fast and high-quality renders let the surroundings light matte
   * surfaces only partly (the preset's envDiffuse) and add a sky light; the
   * path tracer lets them light everything fully. This scales the path-traced
   * exposure so a matte surface facing the camera comes out as bright as in
   * the other renders, and switching engines doesn't change the picture's key.
   */
  private pathExposureMatch(): number {
    const hdri = this.lighting.hdri
    const maps = hdri ? getHdri(hdri.path) : null
    const kind = presetByName(this.lighting.preset).envKind ?? 'room'
    const pano = maps ? maps.map : this.panoramas.get(kind)
    if (!pano) return 1
    const preset = presetByName(this.lighting.preset)
    const envDiffuse = maps ? 1 : (preset.envDiffuse ?? 1)
    // The surface faces the camera; the surroundings are turned by the scene's rotation.
    const facing = new Vector3(0, 0, 1).applyEuler(new Euler(-this.scene.environmentRotation.x, -this.scene.environmentRotation.y, -this.scene.environmentRotation.z, 'ZYX'))
    const env = panoramaIrradiance(pano, facing) * this.scene.environmentIntensity
    const lum = (c: Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b
    let direct = 0
    for (const l of [this.key, this.fill, this.rim]) {
      const d = l.position.clone().sub(l.target.position).normalize()
      direct += Math.max(0, d.z) * l.intensity * lum(l.color)
    }
    const sky = this.hemi.intensity * lum(this.hemi.color.clone().lerp(this.hemi.groundColor, 0.5))
    const raster = direct + env * envDiffuse + sky
    const path = direct + env
    return path > 1e-6 && raster > 1e-6 ? Math.max(0.2, Math.min(1.5, raster / path)) : 1
  }

  private rig(): HqRig {
    return {
      scene: this.scene,
      camera: this.camera,
      root: this.root,
      hemi: this.hemi,
      key: this.key,
      fill: this.fill,
      rim: this.rim,
      dome: this.dome,
      contact: this.contact,
      ground: this.shadowLight,
      plane: this.shadowPlane,
      groundShadow: this.lighting.shadows,
      groundOpacity: this.shadowPlane.material.opacity,
      exposure: presetByName(this.lighting.preset).exposure * 2 ** this.renderSettings.exposure,
      view: this.renderSettings.view,
      lamps: this.hqLamps()
    }
  }

  /** The light objects as the high-quality render moves them: over their size, for soft shadows. */
  private hqLamps(): HqLamp[] {
    const out: HqLamp[] = []
    for (const l of this.lights) {
      const e = this.lightNodes.get(l.id)
      if (!e || !e.light.visible) continue
      out.push({ light: e.light, kind: l.kind, radius: l.kind === 'sun' ? l.radius * DEG : l.radius })
    }
    // Fires' lights: they flicker with the frame, but don't move.
    for (const light of this.smoke.lights()) out.push({ light, kind: 'point', radius: 0 })
    // The area lights' shadow stand-ins move over their panels.
    for (const s of this.areaProxies) {
      const panel = s.userData.panel as { u: Vector3; v: Vector3 } | undefined
      if (panel) out.push({ light: s, kind: 'area', radius: 0, panel })
    }
    return out
  }

  /**
   * Renders the scene and copies it into a 2D context the size of the canvas.
   * `samples` above 0 asks for the high-quality render with that many passes.
   */
  /** The size of a small picture being made (renderView), in place of the canvas's. */
  private small: { rw: number; rh: number } | null = null
  /** The lens of the view being rendered (renderView): how far it is open, and the doc point it is sharp at. */
  private aperture: { blur: number; at: Vec3 } | null = null

  /** Size the renderer draws at: the canvas, scaled down past what the GPU supports. */
  private renderSize(): { rw: number; rh: number } {
    if (this.small) return this.small
    const scale = Math.min(1, maxRenderSize() / Math.max(this.width, this.height))
    return { rw: Math.max(1, Math.round(this.width * scale)), rh: Math.max(1, Math.round(this.height * scale)) }
  }

  /** What the shaders read beyond the scene itself. Other layers have their own, so it is set before every draw. */
  private surroundings(r: WebGLRenderer): HdriMaps | null {
    this.root.updateMatrixWorld(true)
    this.syncAreaShadows()
    setAreaShadows(this.areaProxies.length > 0)
    const preset = presetByName(this.lighting.preset)
    const hdri = this.lighting.hdri
    const maps = hdri ? getHdri(hdri.path, () => this.requestRender()) : null
    this.scene.environment = maps?.env ?? getEnvironment(preset.envKind ?? 'room')
    setEnvDiffuse(maps ? 1 : (preset.envDiffuse ?? 1))
    r.toneMapping = TONE_MAPPING[this.renderSettings.view]
    r.toneMappingExposure = preset.exposure * 2 ** this.renderSettings.exposure
    return maps
  }

  /** Quick pictures wait for every pattern, too: someone keeps this one. */
  private exactly = false

  /** `path` or `hq`: a render that is ready to be shown. Else `samples` passes are drawn here and now (0: the quick preview). */
  private drawInto(ctx: CanvasRenderingContext2D, samples: number, path?: PathRender, hq?: HqRender): void {
    const r = getRenderer()
    const cw = ctx.canvas.width, ch = ctx.canvas.height
    // While the card is away the last picture stays; it is drawn again when the card is back.
    if (!r && contextLost()) return
    if (!r) {
      ctx.clearRect(0, 0, cw, ch)
      return
    }
    // Area light shadows follow the objects as they are now (posed renders included).
    const maps = this.surroundings(r)
    // Smoke runs to the frame shown, and fires set their light, before the scene is drawn.
    const smoky = this.smoke.any(this.objects) && this.smoke.prepare(this.smokeFrame(r))
    const { rw, rh } = this.renderSize()
    const size = r.getSize(new Vector2())
    if (size.x !== rw || size.y !== rh) r.setSize(rw, rh, false)
    const background = this.lighting.hdri?.background && maps ? maps.map : null
    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    ctx.filter = 'none'
    ctx.clearRect(0, 0, cw, ch)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    // Path tracing is for still pictures: animation frames (posed renders) take the high-quality passes.
    const fine = (samples > 0 && this.renderSettings.quality !== 'standard' && this.objects.length > 0) || !!path || !!hq
    if (fine && background) {
      // The high-quality passes keep the objects alone; the surroundings go underneath.
      const shown = this.root.visible, plane = this.shadowPlane.visible
      this.root.visible = false
      this.shadowPlane.visible = false
      this.scene.background = background
      r.render(this.scene, this.camera)
      this.scene.background = null
      this.root.visible = shown
      this.shadowPlane.visible = plane
      ctx.drawImage(r.domElement, 0, 0, rw, rh, 0, 0, cw, ch)
    }
    // Objects whose patterns can't be drawn yet show their last look; finished pictures wait for them instead.
    const back = path || hq ? null : this.patterns.before(r, this.scene, this.camera, this.dressedMeshes(), fine || this.exactly)
    if (path) path.draw(rw, rh)
    else if (hq) hq.resolve()
    else if (!fine || !renderHq(r, this.rig(), rw, rh, this.renderSettings, samples)) {
      this.scene.background = background
      r.render(this.scene, this.camera)
      this.scene.background = null
    }
    if (smoky) {
      const dir = this.key.position.clone().sub(this.key.target.position)
      this.smoke.draw({
        r, scene: this.scene, camera: this.camera, root: this.root, hide: [this.shadowPlane],
        key: { dir: dir.lengthSq() > 0 ? dir.normalize() : new Vector3(0.3, 1, 0.5).normalize(), color: this.key.color, intensity: this.key.intensity },
        ambient: 0.3 * Math.max(0.2, Math.min(2, this.lighting.intensity))
      })
    }
    back?.()
    ctx.drawImage(r.domElement, 0, 0, rw, rh, 0, 0, cw, ch)
    ctx.restore()
  }

  /**
   * Renders a temporary pose into `out`. `spin` is Motion's turntable (every
   * object turned in place about the vertical axis); `orbit` turns the scene
   * as one piece, which is what a compound object like a tile with a glyph
   * needs.
   */
  /** Objects and groups with constraints, by id. */
  private constrained(): Map<string, ConstraintData[]> {
    const out = new Map<string, ConstraintData[]>()
    for (const o of this.objects) if (o.constraints?.length) out.set(o.id, o.constraints)
    for (const g of this.groups) if (g.constraints?.length) out.set(g.id, g.constraints)
    return out
  }

  // ── The 3D space (space/) ───────────────────────────────────────────────

  /** Set while the 3D space shows this scene: it is told of every change. */
  private viewer: (() => void) | null = null

  get inSpace(): boolean {
    return this.viewer !== null
  }

  /** The 3D space shows this scene from here on (null: no longer). The canvas's own picture then waits until someone needs it. */
  showIn(viewer: (() => void) | null): void {
    if (this.disposed) return
    this.viewer = viewer
    if (viewer) {
      if (this.frame > 0) cancelAnimationFrame(this.frame)
      if (this.settleTimer) clearTimeout(this.settleTimer)
      this.settleTimer = null
      this.stopPath()
      this.drawn++
      this.liveDue = false
      this.frame = WAITS
    } else if (this.frame === WAITS || this.stale) {
      this.frame = 0
      this.requestRender()
    }
  }

  /** The meshes that show a node (all of the scene without one), copies made by its graphs hanging under them. */
  shownMeshes(id?: string): { id: string; mesh: Mesh }[] {
    this.root.updateMatrixWorld(true)
    const ids = id === undefined ? [...this.meshes.keys()] : this.meshes.has(id) ? [id] : this.descendants(id)
    return ids.flatMap((i) => {
      const mesh = this.meshes.get(i)?.mesh
      return mesh && this.shown(mesh) ? [{ id: i, mesh }] : []
    })
  }

  /** The box round a node as shown, or round the whole scene, world pixels. */
  shownBox(id?: string): Box3 {
    const box = new Box3()
    const light = id === undefined ? undefined : this.getLight(id)
    if (light) return box.setFromCenterAndSize(this.docToWorld(light.position.x, light.position.y, light.position.z), new Vector3(60, 60, 60))
    for (const { mesh } of this.shownMeshes(id)) box.expandByObject(mesh)
    return box
  }

  /**
   * Draws the scene through a camera of the space's own into the renderer's canvas, which has
   * been cleared and sized. `plain` shows everything in that one material. `still`: only the
   * camera moved since the last time, so the lights' shadows stand.
   */
  drawFree(r: WebGLRenderer, camera: PerspectiveCamera | OrthographicCamera, o: { plain?: Material; /** As the meshes are dressed now, without the surroundings: for telling them apart. */ bare?: boolean; /** Only the surroundings behind the objects. */ sky?: boolean; still?: boolean }): void {
    const plane = this.shadowPlane.visible, objects = this.root.visible, auto = r.shadowMap.autoUpdate, tone = r.toneMapping, exposure = r.toneMappingExposure
    // The canvas's shadow belongs to the canvas.
    this.shadowPlane.visible = false
    r.shadowMap.autoUpdate = false
    let back: (() => void) | null = null
    try {
      if (o.plain || o.bare) {
        this.root.updateMatrixWorld(true)
        r.toneMapping = NoToneMapping
        this.scene.overrideMaterial = o.plain ?? null
        r.render(this.scene, camera)
        return
      }
      const maps = this.surroundings(r)
      if (o.sky) {
        this.root.visible = false
        this.scene.background = maps ? maps.map : null
        r.render(this.scene, camera)
        return
      }
      const smoky = this.smoke.any(this.objects) && this.smoke.prepare(this.smokeFrame(r))
      back = this.patterns.before(r, this.scene, camera, this.dressedMeshes(), false)
      r.shadowMap.needsUpdate = !o.still
      this.scene.background = this.lighting.hdri?.background && maps ? maps.map : null
      r.render(this.scene, camera)
      this.scene.background = null
      if (smoky) {
        const dir = this.key.position.clone().sub(this.key.target.position)
        this.smoke.draw({
          r, scene: this.scene, camera, root: this.root, hide: [this.shadowPlane],
          key: { dir: dir.lengthSq() > 0 ? dir.normalize() : new Vector3(0.3, 1, 0.5).normalize(), color: this.key.color, intensity: this.key.intensity },
          ambient: 0.3 * Math.max(0.2, Math.min(2, this.lighting.intensity))
        })
      }
    } finally {
      back?.()
      this.scene.background = null
      this.scene.overrideMaterial = null
      this.root.visible = objects
      this.shadowPlane.visible = plane
      r.shadowMap.autoUpdate = auto
      r.shadowMap.needsUpdate = false
      r.toneMapping = tone
      r.toneMappingExposure = exposure
    }
  }

  /** Whether everything a traced picture reads is there. False when the scene changed while it was made. */
  async freeReady(): Promise<boolean> {
    await this.readyPanorama()
    return this.pathPicturesReady()
  }

  /** A path-traced picture through a camera of the space's own. `live`: one of many while something moves, at that share of the size. */
  traceFree(camera: PerspectiveCamera, w: number, h: number, live: number | null): PathRender {
    const was = this.small
    this.small = { rw: w, rh: h }
    try {
      const s = this.renderSettings
      const path = this.makePath({ ...s, samples: live ? LIVE_SAMPLES : Math.max(64, Math.min(256, s.samples)) }, undefined, () => this.pathRig(camera), live ?? 1)
      if (live) path.settings.live = true
      else path.settings.soft = true
      return path
    } finally {
      this.small = was
    }
  }

  /** The scene node an object, group or bone id stands for. */
  nodeOf(id: string): Object3D | null {
    return this.meshes.get(id)?.mesh ?? this.groupNodes.get(id)?.outer ?? this.boneNodes.get(id)?.node ?? null
  }

  // ── Rigs ─────────────────────────────────────────────────────────────────

  /** A bone and the rig (group) it belongs to. */
  getBone(id: string): { rig: GroupData; bone: BoneData } | undefined {
    for (const g of this.groups) {
      const bone = g.bones?.find((b) => b.id === id)
      if (bone) return { rig: g, bone }
    }
    return undefined
  }

  /** Changes one bone (one sync; the caller makes the undo step). */
  updateBone(id: string, patch: Partial<BoneData>): void {
    const found = this.getBone(id)
    if (!found) return
    this.updateGroup(found.rig.id, { bones: found.rig.bones!.map((b) => (b.id === id ? { ...b, ...patch } : b)) })
  }

  /** Where a bone's joints are on the canvas now (its pose included). */
  boneJoints(id: string): { head: { x: number; y: number }; tail: { x: number; y: number }; depth: number } | null {
    const e = this.boneNodes.get(id)
    if (!e) return null
    this.root.updateMatrixWorld(true)
    const head = e.node.getWorldPosition(new Vector3())
    const tail = e.node.localToWorld(new Vector3(0, boneLength(e.bone), 0))
    // Behind the viewer it has no place on the screen.
    if (this.lens && (this.lens.project(head).depth <= 0 || this.lens.project(tail).depth <= 0)) return null
    return { head: this.worldToCanvas(head), tail: this.worldToCanvas(tail), depth: head.z }
  }

  /** The direction toward the viewer in world space (turns made on screen go about it). */
  viewAxis(): Vector3 {
    if (this.lens) return this.lens.toward.clone()
    this.camera.updateMatrixWorld()
    return new Vector3(0, 0, 1).transformDirection(this.camera.matrixWorld)
  }

  /** The frame a rig's bones stand in, in the world. */
  rigFrame(id: string): Matrix4 | null {
    this.root.updateMatrixWorld(true)
    return this.groupNodes.get(id)?.inner.matrixWorld.clone() ?? null
  }

  /** A bone's rest frame and its pose node, for tools that turn bones by hand. */
  boneFrame(id: string): { node: Object3D; rest: Matrix4; parentRest?: Matrix4 } | null {
    const e = this.boneNodes.get(id)
    return e ? { node: e.node, rest: e.rest, parentRest: e.parentRest } : null
  }

  /** An object's drawn points (unskinned) in a rig's own space, for binding. */
  skinPoints(id: string, rig: string): Float32Array | null {
    const entry = this.meshes.get(id)
    const T = this.skinMatrix(id, rig)
    if (!entry || !T) return null
    const base = entry.plain ?? entry.base ?? entry.mesh.geometry
    const pos = base.getAttribute('position')
    if (!pos) return null
    const out = new Float32Array(pos.count * 3)
    const v = new Vector3()
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(T)
      out[i * 3] = v.x
      out[i * 3 + 1] = v.y
      out[i * 3 + 2] = v.z
    }
    return out
  }

  /** From an object's own unit box to its rig's space. */
  skinMatrix(id: string, rig: string): Matrix4 | null {
    const entry = this.meshes.get(id)
    const ge = this.groupNodes.get(rig)
    if (!entry || !ge) return null
    this.root.updateMatrixWorld(true)
    return ge.inner.matrixWorld.clone().invert().multiply(entry.mesh.matrixWorld)
  }

  /** An object's drawn triangles: an index into skinPoints, or null when every three points make one. */
  skinIndex(id: string): ArrayLike<number> | null {
    const entry = this.meshes.get(id)
    return (entry?.plain ?? entry?.base ?? entry?.mesh.geometry)?.index?.array ?? null
  }

  /** An object's drawn points in the world, bent as they show now. */
  worldPoints(id: string): Float32Array | null {
    const entry = this.meshes.get(id)
    if (!entry) return null
    // Of the shape itself, one for each skin weight, whatever raised detail adds.
    let bent = entry.plain ?? entry.mesh.geometry
    const o = entry.plain && this.getObject(id), mats = o && o.skin && this.skinMatrices(o, entry.mesh), weights = o && o.skin && getData(o.skin.weights)
    if (mats && weights && weights.length === bent.getAttribute('position').count * WEIGHT_STRIDE) bent = skinGeometry(bent, weights as Float32Array, mats)
    const pos = bent.getAttribute('position')
    if (!pos) return null
    this.root.updateMatrixWorld(true)
    const out = new Float32Array(pos.count * 3), v = new Vector3()
    for (let i = 0; i < pos.count; i++) v.fromBufferAttribute(pos, i).applyMatrix4(entry.mesh.matrixWorld).toArray(out, i * 3)
    return out
  }

  /** Where a canvas point lands on one object, in the world. */
  surfaceHit(id: string, x: number, y: number): Vector3 | null {
    const entry = this.meshes.get(id)
    if (!entry) return null
    if (this.lens) {
      const hit = this.lens.hit(x, y)
      if (hit.id === id) return hit.at
    }
    const at = this.docRay(x, y), ray = new Raycaster(at.origin, at.direction)
    this.root.updateMatrixWorld(true)
    return ray.intersectObject(entry.mesh, false)[0]?.point ?? null
  }

  /** Changes whenever the scene, its pose or its view does. */
  drawKey(): string {
    return `${this.drawn}|${this.lens ? this.lens.key : `${this.width}x${this.height}`}`
  }

  private drawn = 0

  /**
   * One object with a colour (0..1) per drawn point, on its own and see-through
   * around it, canvas sized: for pictures laid over the view.
   */
  pointColorPicture(id: string, colors: Float32Array, into?: HTMLCanvasElement): HTMLCanvasElement | null {
    const entry = this.meshes.get(id)
    const r = getRenderer()
    const g = entry?.mesh.geometry
    // Colours for the shape's own points go over its raised detail.
    if (entry?.shape?.recipe && entry.plain && entry.plain.getAttribute('position').count * 3 === colors.length) colors = spreadValues(entry.shape.recipe, colors, 3)
    if (!entry || !r || !g || g.getAttribute('position').count * 3 !== colors.length) return null
    const lens = this.lens
    if (!lens) this.updateCamera()
    this.root.updateMatrixWorld(true)
    const temp = new BufferGeometry()
    // Attributes of its own: disposing shared ones would take them from the scene's mesh.
    temp.setAttribute('position', new BufferAttribute(g.getAttribute('position').array, 3))
    if (g.index) temp.setIndex(new BufferAttribute(g.index.array, 1))
    // A little shading, so the form still reads.
    const normal = g.getAttribute('normal')
    const shaded = Float32Array.from(colors)
    if (normal) {
      const m = new Matrix3().getNormalMatrix(entry.mesh.matrixWorld), n = new Vector3(), eye = this.viewAxis()
      for (let i = 0; i < normal.count; i++) {
        const k = 0.55 + 0.45 * Math.abs(n.fromBufferAttribute(normal, i).applyMatrix3(m).normalize().dot(eye))
        for (let c = 0; c < 3; c++) shaded[i * 3 + c] *= k
      }
    }
    temp.setAttribute('color', new BufferAttribute(shaded, 3))
    const material = new MeshBasicMaterial({ vertexColors: true, toneMapped: false, side: DoubleSide })
    const mesh = new Mesh(temp, material)
    mesh.matrixAutoUpdate = false
    mesh.matrix.copy(entry.mesh.matrixWorld)
    const scene = new Scene()
    scene.add(mesh)
    const { rw, rh } = lens ? { rw: Math.round(lens.width * lens.dpr), rh: Math.round(lens.height * lens.dpr) } : this.renderSize()
    const size = r.getSize(new Vector2())
    if (size.x !== rw || size.y !== rh) r.setSize(rw, rh, false)
    r.render(scene, lens ? lens.camera() : this.camera)
    const out = into ?? document.createElement('canvas')
    out.width = rw
    out.height = rh
    out.getContext('2d')!.drawImage(r.domElement, 0, 0, rw, rh, 0, 0, rw, rh)
    temp.dispose()
    material.dispose()
    return out
  }

  /** A rig's bones at rest, as segments in its own space. */
  boneSegments(rig: string): { id: string; name: string; deform: boolean; head: Vector3; tail: Vector3 }[] {
    const g = this.getGroup(rig)
    return (g?.bones ?? []).map((b) => ({
      id: b.id,
      name: b.name,
      deform: b.deform !== false,
      head: this.docToWorld(b.head.x, b.head.y, b.head.z),
      tail: this.docToWorld(b.tail.x, b.tail.y, b.tail.z)
    }))
  }

  private syncBones(): void {
    const seen = new Set<string>()
    const to = (x: number, y: number, z: number): Vector3 => this.docToWorld(x, y, z)
    for (const g of this.groups) {
      if (!g.bones?.length) continue
      const ge = this.groupNodes.get(g.id)
      if (!ge) continue
      const parents = boneParents(g.bones)
      const rests = new Map<string, Matrix4>()
      for (const b of boneOrder(g.bones)) {
        seen.add(b.id)
        let e = this.boneNodes.get(b.id)
        if (!e) {
          const node = new Object3D()
          node.userData.boneId = b.id
          e = { node, rig: g.id, bone: b, rest: new Matrix4() }
          this.boneNodes.set(b.id, e)
        }
        const p = parents.get(b.id)
        e.rig = g.id
        e.bone = b
        e.rest = restMatrix(b, to)
        e.parentRest = p ? rests.get(p) : undefined
        rests.set(b.id, e.rest)
        const into = p ? this.boneNodes.get(p)!.node : ge.inner
        if (e.node.parent !== into) into.add(e.node)
        setLocal(e.node, boneLocal(e.rest, e.parentRest, poseValues(b.pose)))
      }
    }
    for (const [id, e] of this.boneNodes) {
      if (seen.has(id)) continue
      e.node.removeFromParent()
      this.boneNodes.delete(id)
    }
  }

  /** Inverse kinematics for every bone that has it, in bone order. Matrices must be current. */
  private solveIk(): void {
    if (!this.boneNodes.size) return
    for (const g of this.groups) {
      if (!g.bones?.some((b) => b.ik && b.ik.on !== false)) continue
      for (const b of boneOrder(g.bones)) {
        const ik = b.ik
        if (!ik || ik.on === false) continue
        const target = this.nodeOf(ik.target)
        const e = this.boneNodes.get(b.id)
        if (!target || !e || target === e.node) continue
        const chain: Object3D[] = []
        let cur: Object3D | null = e.node
        for (let i = 0; i < Math.max(1, Math.min(16, Math.round(ik.chain))) && cur?.userData.boneId; i++) {
          chain.push(cur)
          cur = cur.parent
        }
        const pole = ik.pole ? this.nodeOf(ik.pole) : null
        solveIk(chain, boneLength(b), target.getWorldPosition(new Vector3()), pole ? pole.getWorldPosition(new Vector3()) : null, ik.influence ?? 1)
      }
    }
  }

  /** Bone matrices for a skinned object, in its own unit frame. Matrices must be current. */
  private skinMatrices(o: ObjectData, mesh: Mesh): Matrix4[] | null {
    const skin = o.skin
    const ge = skin && this.groupNodes.get(skin.rig)
    if (!skin || !ge) return null
    const A = ge.inner.matrixWorld
    const Ainv = A.clone().invert()
    const O = mesh.matrixWorld
    const Oinv = O.clone().invert()
    return skin.bones.map((id) => {
      const e = this.boneNodes.get(id)
      if (!e) return new Matrix4()
      // World change of the bone from rest: node · rest⁻¹ · A⁻¹, seen from the object.
      return Oinv.clone().multiply(e.node.matrixWorld).multiply(e.rest.clone().invert()).multiply(Ainv).multiply(O)
    })
  }

  private applySkins(): void {
    for (const o of this.objects) {
      if (!o.skin) continue
      const entry = this.meshes.get(o.id)
      if (!entry || this.live.has(o.id)) continue
      const weights = this.skinWeights(o, entry)
      const base = entry.mesh.geometry
      const count = base.getAttribute('position')?.count ?? 0
      if (!weights || weights.length !== count * WEIGHT_STRIDE) {
        this.issues.set(o.id, [...(this.issues.get(o.id) ?? []).filter((s) => !s.startsWith('skin')), 'skin: the model changed since it was bound; bind it again'])
        continue
      }
      // It fits (again): an earlier complaint is over.
      const told = this.issues.get(o.id)
      if (told?.some((s) => s.startsWith('skin'))) this.issues.set(o.id, told.filter((s) => !s.startsWith('skin')))
      const mats = this.skinMatrices(o, entry.mesh)
      if (!mats) continue
      entry.skinGeo = skinGeometry(base, weights, mats, entry.skinGeo)
      entry.base = base
      entry.mesh.geometry = entry.skinGeo
    }
  }

  /** Runs every constraint, targets first. Node transforms must hold their unconstrained values. */
  private applyConstraints(): void {
    const owners = this.constrained()
    if (!owners.size) return
    for (const id of constraintOrder(owners)) {
      const n = this.nodeOf(id)
      if (n) solveConstraints(n, owners.get(id)!, (t) => this.nodeOf(t))
    }
  }

  /** Puts a node back where its data places it, before keyframes and constraints. */
  private placeFromData(id: string): void {
    const g = this.getGroup(id)
    const ge = this.groupNodes.get(id)
    if (g && ge) {
      ge.outer.position.copy(this.docToWorld(g.position.x, g.position.y, g.position.z))
      ge.outer.rotation.set(g.rotation.x, g.rotation.y, g.rotation.z, 'XYZ')
      ge.outer.scale.setScalar(Math.max(0.001, g.scale))
      return
    }
    const o = this.getObject(id)
    const m = this.meshes.get(id)?.mesh
    if (!o || !m) return
    m.position.copy(this.meshOrigin(o))
    m.rotation.set(o.rotation.x, o.rotation.y, o.rotation.z, 'XYZ')
    m.scale.set(Math.max(0.5, o.size.w), Math.max(0.5, o.size.h), Math.max(0.5, o.size.d))
  }

  /** The target's world transform now, to store as a new constraint's `rest`. */
  constraintRest(id: string): ConstraintData['rest'] | undefined {
    const n = this.nodeOf(id)
    return n ? restOf(n) : undefined
  }

  renderPosed(out: HTMLCanvasElement, pose: ScenePose): void {
    if (this.disposed) return
    const ctx = out.getContext('2d')
    if (!ctx) return
    this.poseGraphs(pose.anim, pose.final ?? renderMode.final)
    if (pose.final ?? renderMode.final) this.finishShapes()
    // Exports get the full render; live playback gets the quick one.
    this.exactly = pose.final ?? renderMode.final
    try {
      this.withPose(pose, () => this.drawInto(ctx, (pose.final ?? renderMode.final) ? Math.min(this.renderSettings.samples, POSED_SAMPLES) : 0))
    } finally {
      this.exactly = false
    }
  }

  /**
   * A rig's bones in the world, by bone id, with these animated values on top
   * of its pose (IK and constraints run). Null values give the pose it has now.
   */
  posedBones(rig: string, objects: SceneAnim['objects'] | null): Map<string, Matrix4> {
    const out = new Map<string, Matrix4>()
    this.withPose({ spin: 0, anim: { objects: objects ?? {}, values: {} } }, () => {
      for (const [id, e] of this.boneNodes) if (e.rig === rig) out.set(id, e.node.matrixWorld.clone())
    }, true)
    return out
  }

  /** A rig's bones at rest in the world as the rig sits now, by bone id, parents first. */
  restBones(rig: string): { id: string; bone: BoneData; parent?: string; world: Matrix4 }[] {
    const g = this.getGroup(rig)
    const ge = this.groupNodes.get(rig)
    if (!g?.bones?.length || !ge) return []
    this.root.updateMatrixWorld(true)
    const parents = boneParents(g.bones)
    return boneOrder(g.bones).map((bone) => ({ id: bone.id, bone, parent: parents.get(bone.id), world: ge.inner.matrixWorld.clone().multiply(this.boneNodes.get(bone.id)!.rest) }))
  }

  /** What geometry nodes made of an object besides its own mesh, copies as triangles of their own: all of them, or about `most` triangles to measure by. */
  graphPieces(id: string, most?: number): { geometry: BufferGeometry; world: Matrix4; of: number; extra: Extra }[] {
    this.root.updateMatrixWorld(true)
    const list = this.meshes.get(id)?.graph?.extras ?? []
    return list.map((extra) => {
      const { part, of } = most ? fewer(extra.part, most / list.length) : { part: extra.part, of: 1 }
      return { geometry: realized(part), world: extra.mesh.matrixWorld.clone(), of, extra }
    })
  }

  /** The same as they are drawn, with the object's own mesh, in the object's own frame. */
  objectParts(id: string): { frame: Matrix4; own: BufferGeometry | null; extras: Extra[] } | null {
    const e = this.meshes.get(id)
    if (!e) return null
    const own = e.plain ?? e.base ?? e.mesh.geometry
    for (const x of e.graph?.extras ?? []) x.mesh.updateMatrix()
    return { frame: new Matrix4().compose(e.mesh.position, e.mesh.quaternion, new Vector3(1, 1, 1)), own: own.getAttribute('position').count ? own : null, extras: e.graph?.extras ?? [] }
  }

  /** Everything a graph made as one surface, for what works on a single mesh; null when the object's own mesh is all there is. */
  private wholeGraph(e: MeshEntry): BufferGeometry | null {
    const g = e.graph
    if (!g?.extras.length) return null
    if (g.whole) return g.whole
    const own = e.plain ?? e.base ?? e.mesh.geometry, list = own.getAttribute('position').count ? [own.clone()] : []
    for (const x of g.extras) {
      x.mesh.updateMatrix()
      const flat = realized(x.part)
      list.push((flat === x.part.geometry ? flat.clone() : flat).applyMatrix4(x.mesh.matrix))
    }
    for (const l of list) l.deleteAttribute('color')
    return (g.whole = mergeGeometries(list))
  }

  /** The material of a piece a graph made, for a file, and what it looks like. */
  private pieceLook(o: ObjectData, e: MeshEntry, x: Extra): { look: ObjectData; material: MeshStandardMaterial } {
    if (x.own) return { look: { ...o, material: undefined, glow: undefined, ...x.own.spec, shape: o.shape } as ObjectData, material: withPictures(x.own.material) as MeshStandardMaterial }
    return { look: o, material: tileMaterial(this.fileMaterials(o, e) as MeshStandardMaterial | MeshStandardMaterial[], 0) }
  }

  /**
   * Every shown object with the geometry its skin deforms (unskinned), for
   * writing model files with bones. What geometry nodes made besides the
   * object's own mesh comes as parts of its own; `most`: with about that many
   * triangles of an object's copies, the rest counted in `of`.
   */
  exportParts(only?: Set<string>, most?: number): { of?: number; piece?: boolean;  object: ObjectData; geometry: BufferGeometry; world: Matrix4; material: MeshStandardMaterial; tiles?: MeshStandardMaterial[]; weights?: Float32Array; shape?: RaisedShape }[] {
    this.finishShapes()
    this.root.updateMatrixWorld(true)
    const wanted = (id: string): boolean => {
      if (!only) return true
      for (let at: string | undefined = id; at; at = this.parents.get(at)) if (only.has(at)) return true
      return false
    }
    return this.objects.flatMap((o) => {
      const e = this.meshes.get(o.id)
      if (!e || !this.shown(e.mesh) || !wanted(o.id)) return []
      const look = this.fileMaterials(o, e) as MeshStandardMaterial | MeshStandardMaterial[]
      // `tiles`: a material for each texture tile; `material` is the first.
      const pieces = this.graphPieces(o.id, most).map((p) => {
        const { look: worn, material } = this.pieceLook(o, e, p.extra)
        return { object: worn, geometry: p.geometry, world: p.world, material, of: p.of, piece: true }
      })
      const own = { object: o, geometry: o.skin && e.base ? e.base : e.mesh.geometry, world: e.mesh.matrixWorld.clone(), material: tileMaterial(look, 0), ...(Array.isArray(look) ? { tiles: look } : {}), weights: this.skinWeights(o, e) ?? undefined, shape: e.shape }
      return own.geometry.getAttribute('position').count || !pieces.length ? [own, ...pieces] : pieces
    })
  }

  /** Poses the scene, runs `use`, and puts everything back. `bonesOnly` leaves the skinned meshes undeformed. */
  private withPose(pose: ScenePose, use: () => void, bonesOnly = false): void {
    const saved: [Object3D, Vector3, Quaternion, Vector3, boolean][] = []
    const savedMats: [MeshStandardMaterial, number, boolean, boolean][] = []
    const savedGeos: [Mesh, BufferGeometry][] = []
    const keep = (node: Object3D): void => {
      if (!saved.some((s) => s[0] === node)) saved.push([node, node.position.clone(), node.quaternion.clone(), node.scale.clone(), node.visible])
    }
    const fade = (mesh: Mesh, k: number): void => {
      for (const mat of materialsOf(mesh.material) as MeshStandardMaterial[]) {
        if (!savedMats.some((m) => m[0] === mat)) savedMats.push([mat, mat.opacity, mat.transparent, mat.depthWrite])
        const op = Math.max(0, Math.min(1, mat.opacity * k))
        mat.opacity = op
        mat.transparent = op < 0.999
        mat.depthWrite = op > 0.5
      }
    }
    const anim = pose.anim
    let savedLighting: LightingState | null = null
    let posedCamera = false
    // Constrained nodes start from their data; the constraints run again after the keyframes.
    const owners = this.constrained()
    for (const id of owners.keys()) {
      const n = this.nodeOf(id)
      if (!n) continue
      keep(n)
      this.placeFromData(id)
    }
    // Bones start from their pose with the keyframes on top; IK runs again after.
    for (const [id, e] of this.boneNodes) {
      keep(e.node)
      const a = anim?.objects[id]
      setLocal(e.node, boneLocal(e.rest, e.parentRest, a ? { ...poseValues(e.bone.pose), ...a } : poseValues(e.bone.pose)))
    }
    const posedBase = new Map<string, BufferGeometry>()
    // Raised detail follows the shape under it as shape keys and cloth bend it.
    const raisedNow: BufferGeometry[] = []
    const moving = !this.exactly && !bonesOnly && !!anim && this.raised.any() && this.onTheMove(anim.time ?? playheadTime())
    const lights = new Map<string, RaisedShape>()
    /** The raised shape to bend: a coarse one while the timeline runs, if the finished one is too large to keep up. */
    const shapeNow = (o: ObjectData, entry: MeshEntry): RaisedShape | undefined => {
      const light = moving ? lights.get(o.id) ?? this.raised.light(o.id) : undefined
      if (!light) return entry.shape
      if (!lights.has(o.id)) groupTiles(light.geometry, gridOf(o))
      lights.set(o.id, light)
      return light
    }
    const raise = (o: ObjectData, entry: MeshEntry, bent: BufferGeometry): BufferGeometry => {
      const shape = shapeNow(o, entry)
      if (!shape) return bent
      if (bent === entry.plain) return shape.geometry
      const by = bent.getAttribute('position').array as Float32Array
      const kept = entry.bent
      if (kept?.shape === shape && kept.by.length === by.length && kept.by.every((v, i) => v === by[i])) return kept.geometry
      const g = raisedOver(shape, bent)
      if (!g) return bent
      if (moving) raisedNow.push(g)
      else {
        kept?.geometry.dispose()
        entry.bent = { shape, by: by.slice(), geometry: g }
      }
      return g
    }
    if (anim) {
      for (const [id, a] of Object.entries(anim.objects)) {
        const g = this.getGroup(id)
        const ge = this.groupNodes.get(id)
        if (g && ge) {
          const outer = ge.outer
          keep(outer)
          if (a.x !== undefined || a.y !== undefined || a.z !== undefined) {
            outer.position.copy(this.docToWorld(a.x ?? g.position.x, a.y ?? g.position.y, a.z ?? g.position.z))
          }
          if (a.rotation_x !== undefined || a.rotation_y !== undefined || a.rotation_z !== undefined) {
            outer.rotation.set(
              a.rotation_x !== undefined ? a.rotation_x * DEG : g.rotation.x,
              a.rotation_y !== undefined ? a.rotation_y * DEG : g.rotation.y,
              a.rotation_z !== undefined ? -a.rotation_z * DEG : g.rotation.z,
              'XYZ'
            )
          }
          if (a.scale !== undefined) outer.scale.setScalar(Math.max(0.0001, g.scale * a.scale))
          if (a.opacity !== undefined) {
            outer.traverse((n) => {
              if ((n as Mesh).isMesh) fade(n as Mesh, a.opacity!)
            })
            if (a.opacity <= 0.001) outer.visible = false
          }
          continue
        }
        const entry = this.meshes.get(id)
        const o = this.getObject(id)
        if (!entry || !o) continue
        const mesh = entry.mesh
        keep(mesh)
        if (a.x !== undefined || a.y !== undefined || a.z !== undefined) {
          mesh.position.copy(this.docToWorld(a.x ?? o.position.x, a.y ?? o.position.y, a.z ?? o.position.z))
        }
        if (a.rotation_x !== undefined || a.rotation_y !== undefined || a.rotation_z !== undefined) {
          mesh.rotation.set(
            a.rotation_x !== undefined ? a.rotation_x * DEG : o.rotation.x,
            a.rotation_y !== undefined ? a.rotation_y * DEG : o.rotation.y,
            a.rotation_z !== undefined ? -a.rotation_z * DEG : o.rotation.z,
            'XYZ'
          )
        }
        if (a.scale !== undefined) {
          const k = Math.max(0.0001, a.scale)
          mesh.scale.set(Math.max(0.5, o.size.w) * k, Math.max(0.5, o.size.h) * k, Math.max(0.5, o.size.d) * k)
        }
        // A moved pivot: the object turns and scales about it, so its origin follows the posed values.
        if (o.pivot && (a.rotation_x !== undefined || a.rotation_y !== undefined || a.rotation_z !== undefined || a.scale !== undefined)) {
          const at = { x: a.x ?? o.position.x, y: a.y ?? o.position.y, z: a.z ?? o.position.z }
          mesh.position.copy(this.meshOrigin(o, at, { x: mesh.rotation.x, y: mesh.rotation.y, z: mesh.rotation.z }, Math.max(0.0001, a.scale ?? 1)))
        } else if (o.pivot && (a.x !== undefined || a.y !== undefined || a.z !== undefined)) {
          mesh.position.copy(this.meshOrigin(o, { x: a.x ?? o.position.x, y: a.y ?? o.position.y, z: a.z ?? o.position.z }))
        }
        if (a.opacity !== undefined) {
          const op = Math.max(0, Math.min(1, a.opacity))
          for (const mat of [...materialsOf(mesh.material), ...[...(entry.graph?.looks.values() ?? [])].map((d) => d.material)] as MeshStandardMaterial[]) {
            savedMats.push([mat, mat.opacity, mat.transparent, mat.depthWrite])
            mat.opacity = op
            mat.transparent = op < 0.999
            mat.depthWrite = op > 0.5
          }
          mesh.visible = op > 0.001
        }
      }
      for (const [id, w] of Object.entries(anim.shapes ?? {})) {
        const entry = this.meshes.get(id)
        const o = this.getObject(id)
        if (!entry || !o?.shapeKeys?.length || hasModifiers(o) || this.live.has(id)) continue
        const geo = raise(o, entry, keyedGeometry(o, { ...restWeights(o), ...w }) ?? meshGeometry(o.mesh))
        if (o.skin) posedBase.set(id, geo)
        else if (geo !== entry.mesh.geometry) {
          savedGeos.push([entry.mesh, entry.mesh.geometry])
          entry.mesh.geometry = geo
        }
      }
      // Cloth and soft bodies: their point caches at this moment.
      if (anim.time !== undefined) {
        for (const o of this.objects) {
          const entry = o.pointCache && this.meshes.get(o.id)
          if (!entry || this.live.has(o.id)) continue
          const moved = cachedGeometry(o, entry.plain ?? entry.mesh.geometry, anim.time)
          const geo = moved && raise(o, entry, moved)
          if (!geo || geo === entry.mesh.geometry) continue
          if (o.skin) posedBase.set(o.id, geo)
          else {
            savedGeos.push([entry.mesh, entry.mesh.geometry])
            entry.mesh.geometry = geo
          }
        }
      }
      const v = anim.values
      if (v.light_direction !== undefined || v.light_intensity !== undefined) {
        savedLighting = { ...this.lighting }
        this.lighting = {
          ...this.lighting,
          ...(v.light_direction !== undefined ? { direction: ((v.light_direction % 360) + 360) % 360 } : {}),
          ...(v.light_intensity !== undefined ? { intensity: Math.max(0, Math.min(2, v.light_intensity)) } : {})
        }
      }
      if (v.camera !== undefined || v.camera_yaw !== undefined || v.camera_pitch !== undefined || v.camera_zoom !== undefined) {
        posedCamera = true
        // A keyed camera switch picks the shot; a number with no camera keeps the active view.
        const shot = v.camera !== undefined ? Math.round(v.camera) : undefined
        const cam = shot ? this.cameras.find((c) => c.number === shot) : undefined
        const base = cam ? cameraView(cam) : shot === 0 ? this.ownView : this.view
        // Keyed orbit angles replace the shot's; its zoom, pan, lens and roll stay.
        this.posedView = {
          ...base,
          yaw: v.camera_yaw ?? base.yaw,
          pitch: Math.max(-85, Math.min(85, v.camera_pitch ?? base.pitch))
        }
        this.zoom = Math.max(0.05, v.camera_zoom ?? 1)
        this.updateCamera()
      }
      if (savedLighting || posedCamera) this.syncLights()
    }
    if (this.boneNodes.size) {
      this.root.updateMatrixWorld(true)
      this.solveIk()
    }
    if (owners.size) {
      this.root.updateMatrixWorld(true)
      for (const id of constraintOrder(owners)) {
        const n = this.nodeOf(id)
        if (n) solveConstraints(n, owners.get(id)!, (t) => this.nodeOf(t))
      }
    }
    if (!bonesOnly && (this.boneNodes.size || posedBase.size)) {
      this.root.updateMatrixWorld(true)
      for (const o of this.objects) {
        const entry = o.skin && this.meshes.get(o.id)
        if (!entry || this.live.has(o.id)) continue
        const shape = shapeNow(o, entry)
        const base = posedBase.get(o.id) ?? (shape !== entry.shape ? shape!.geometry : entry.base ?? entry.mesh.geometry)
        const weights = this.skinWeights(o, entry, shape)
        const mats = this.skinMatrices(o, entry.mesh)
        if (!weights || !mats || weights.length !== (base.getAttribute('position')?.count ?? 0) * WEIGHT_STRIDE) continue
        entry.poseGeo = skinGeometry(base, weights, mats, entry.poseGeo)
        savedGeos.push([entry.mesh, entry.mesh.geometry])
        entry.mesh.geometry = entry.poseGeo
      }
    }
    if (Math.abs(pose.spin) > 1e-6) {
      // Every object turns in place; a group is one object here, turning about its pivot.
      const turnGroups = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), pose.spin)
      for (const g of this.groups) {
        if (this.parents.get(g.id)) continue
        const outer = this.groupNodes.get(g.id)?.outer
        if (!outer) continue
        keep(outer)
        outer.quaternion.premultiply(turnGroups)
      }
      const turn = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), pose.spin)
      for (const [id, { mesh }] of this.meshes) {
        if (this.parents.get(id)) continue
        keep(mesh)
        mesh.quaternion.premultiply(turn)
      }
    }
    if (pose.orbit) {
      const { yaw, pitch, lean, pivot, center } = pose.orbit
      const p = new Vector3(pivot.x, pivot.y, pivot.z)
      const q = new Quaternion().setFromEuler(new Euler(pitch, yaw, 0, 'YXZ'))
      if (lean) q.premultiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), lean))
      this.root.quaternion.copy(q)
      // Rotating about the pivot: it must stay where it is.
      this.root.position.copy(p).sub(p.clone().applyQuaternion(q))
      if (center) {
        // Slide sideways in the camera's own frame, keeping the depth (and so the size).
        const seen = p.clone().applyMatrix4(this.camera.matrixWorldInverse)
        this.root.position.add(new Vector3(-seen.x, -seen.y, 0).applyQuaternion(this.camera.quaternion))
      }
    }
    const ground = this.shadowPlane.visible
    if (pose.ground === false) this.shadowPlane.visible = false
    this.root.updateMatrixWorld(true)
    this.posing = true
    this.smokeTime = anim?.time ?? null
    try {
      use()
    } finally {
      this.posing = false
      this.smokeTime = null
      for (const [node, pos, q, s, visible] of saved) {
        node.position.copy(pos)
        node.quaternion.copy(q)
        node.scale.copy(s)
        node.visible = visible
      }
      for (const [mat, op, transparent, depthWrite] of savedMats) {
        mat.opacity = op
        mat.transparent = transparent
        mat.depthWrite = depthWrite
      }
      for (const [mesh, geo] of savedGeos) mesh.geometry = geo
      for (const g of raisedNow) g.dispose()
      if (savedLighting) this.lighting = savedLighting
      if (posedCamera) {
        this.posedView = null
        this.zoom = 1
        this.updateCamera()
      }
      if (savedLighting || posedCamera) this.syncLights()
      this.root.position.set(0, 0, 0)
      this.root.quaternion.identity()
      this.shadowPlane.visible = ground
      this.root.updateMatrixWorld(true)
    }
  }

  /** Bounds of every object in world units (y up), or null when the layer is empty. */
  worldBounds(): { min: Vec3; max: Vec3 } | null {
    if (this.meshes.size === 0) return null
    const box = new Box3()
    this.root.updateMatrixWorld(true)
    for (const { mesh } of this.meshes.values()) if (this.shown(mesh)) box.expandByObject(mesh)
    if (box.isEmpty()) return null
    return { min: { x: box.min.x, y: box.min.y, z: box.min.z }, max: { x: box.max.x, y: box.max.y, z: box.max.z } }
  }

  /** Where a world point lands on the canvas, in document pixels. */
  worldToDoc(p: Vec3): { x: number; y: number } {
    return this.ndcToDoc(new Vector3(p.x, p.y, p.z).project(this.camera))
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, Math.round(width))
    this.height = Math.max(1, Math.round(height))
    this.syncAll()
  }

  dispose(): void {
    this.disposed = true
    this.redraw()
    this.smoke.dispose()
    this.stopManifold()
    this.stopTextures()
    this.stopPaint()
    this.stopCards()
    if (this.frame) cancelAnimationFrame(this.frame)
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.stopPath()
    for (const s of this.areaProxies) {
      s.shadow.map?.dispose()
      s.dispose()
    }
    this.areaProxies = []
    if (this.viewTimer) clearTimeout(this.viewTimer)
    if (this.move.timer) clearTimeout(this.move.timer)
    for (const { bent } of this.meshes.values()) bent?.geometry.dispose()
    this.raised.dispose()
    this.patterns.dispose()
    for (const { mesh, pathMat, plain, was, graph } of this.meshes.values()) {
      dropGraphDraw(graph)
      if (plain) this.releaseGeometry(plain)
      this.releaseGeometry(mesh.geometry)
      materialsOf(mesh.material).forEach(disposeMaterial)
      materialsOf(was).forEach(disposeMaterial)
      materialsOf(pathMat).forEach(disposeMaterial)
    }
    releasePaint(this.meshes.keys())
    this.meshes.clear()
    this.graphs.dispose()
    for (const entry of this.lightNodes.values()) this.disposeLamp(entry)
    this.lightNodes.clear()
    this.shadowPlane.geometry.dispose()
    this.shadowPlane.material.dispose()
    this.shadowLight.shadow.map?.dispose()
  }

  // ── Queries ─────────────────────────────────────────────────────────────

  /** Topmost object under a document point. */
  pick(x: number, y: number): string | null {
    if (this.objects.length === 0) return null
    const ray = new Raycaster()
    if (this.lens) {
      const { id } = this.lens.hit(x, y)
      if (!id || !this.isLocked(id)) return id
      const at = this.lens.ray(x, y)
      ray.set(at.origin, at.direction)
    } else ray.setFromCamera(new Vector2((x / this.width) * 2 - 1, -((y / this.height) * 2 - 1)), this.camera)
    this.root.updateMatrixWorld(true)
    const hits = ray.intersectObjects(this.root.children, true)
    // The raycaster tests hidden meshes too; locked objects let clicks through.
    const hit = hits.find((h) => {
      const id = h.object.userData.objectId as string | undefined
      return id && this.shown(h.object) && !this.isLocked(id)
    })?.object
    return hit ? (hit.userData.objectId as string) : null
  }

  /** The light whose marker is within `tolerance` doc pixels of a point. */
  pickLight(x: number, y: number, tolerance: number): string | null {
    let best: string | null = null, bestD = tolerance
    for (const l of this.lights) {
      const p = this.lightMarker(l.id)
      if (!p) continue
      const d = Math.hypot(p.x - x, p.y - y)
      if (d <= bestD) {
        best = l.id
        bestD = d
      }
    }
    return best
  }

  /** Where a light's marker sits on the canvas, doc pixels: a sun's at the edge of the canvas, toward the sun. */
  lightMarker(id: string): { x: number; y: number } | null {
    const l = this.getLight(id)
    if (!l) return null
    if (l.kind === 'sun') {
      const t = this.worldToDoc(this.docToWorld(l.target.x, l.target.y, l.target.z))
      const p = this.worldToDoc(this.docToWorld(l.position.x, l.position.y, l.position.z))
      const dx = p.x - t.x, dy = p.y - t.y
      const len = Math.hypot(dx, dy)
      const reach = Math.min(this.width, this.height) * 0.42
      return len < 1e-3 ? t : { x: this.width / 2 + (dx / len) * reach, y: this.height / 2 + (dy / len) * reach }
    }
    return this.worldToDoc(this.docToWorld(l.position.x, l.position.y, l.position.z))
  }

  /** Screen-aligned bounding box of an object, in document pixels. */
  projectedBox(id: string): DocBox | null {
    const marker = this.lightMarker(id)
    if (marker) return { x: marker.x - 14, y: marker.y - 14, w: 28, h: 28 }
    // The cache is cleared whenever objects, groups or the view change.
    const cached = this.boxCache.get(id)
    if (cached) return cached.box
    const meshes: Mesh[] = []
    const own = this.meshes.get(id)?.mesh
    if (own) meshes.push(own)
    else if (this.getGroup(id)) {
      for (const d of this.descendants(id)) {
        const m = this.meshes.get(d)?.mesh
        if (m && this.shown(m)) meshes.push(m)
      }
    }
    if (!meshes.length) return null
    this.root.updateMatrixWorld(true)
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const mesh of meshes) {
      eachPoint(mesh, Math.max(200, 8000 / meshes.length), (v) => {
        const p = this.ndcToDoc(v.project(this.camera))
        if (p.x < x0) x0 = p.x
        if (p.x > x1) x1 = p.x
        if (p.y < y0) y0 = p.y
        if (p.y > y1) y1 = p.y
      })
    }
    // A graph that made nothing (yet): where the object is.
    if (x0 > x1) {
      const p = this.ndcToDoc(new Vector3().setFromMatrixPosition(meshes[0].matrixWorld).project(this.camera))
      x0 = x1 = p.x
      y0 = y1 = p.y
    }
    const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    this.boxCache.set(id, { key: '', box })
    return box
  }

  /** A group of the scene's meshes in metres (1 px = 1 cm), for GLB export. */
  /**
   * The scene as plain three.js meshes for a model file, 1 cm to the pixel.
   * `only` limits it to those objects and groups (and what the groups hold).
   */
  /** A copy of an object's material for a file. The view fakes glass with blending; files that know real glass (glTF) get it from the note left here. */
  exportMaterial(o: ObjectData, material: MeshStandardMaterial): MeshStandardMaterial {
    const mat = material.clone()
    const p = resolveMaterial(o, this.glassSizeOf(o.id))
    if (p.transmission > 0) {
      mat.userData = {
        ...mat.userData,
        sxGlass: { transmission: p.transmission, ior: p.ior, thickness: p.thickness, color: p.attenuationColor, distance: p.attenuationDistance, opacity: o.opacity ?? 1 } satisfies ExportGlass
      }
    }
    return mat
  }

  /** `whole`: an object over texture tiles stays one mesh (for printing, where only its shape and colour count); otherwise each tile becomes a mesh with its own pictures. `copies`: what geometry nodes put in many places stays one mesh with a list of places, for files that can hold that; otherwise every copy is written out. */
  exportGroup(only?: Set<string>, whole = false, copies = false): Group {
    this.finishShapes()
    const g = new Group()
    const wanted = (id: string): boolean => {
      if (!only) return true
      for (let at: string | undefined = id; at; at = this.parents.get(at)) if (only.has(at)) return true
      return false
    }
    this.root.updateMatrixWorld(true)
    // Groups become nodes of their own, so the model keeps its structure in other 3D apps.
    const made = new Map<string, Group>()
    const holder = (id: string | undefined): Group => {
      if (!id) return g
      const known = made.get(id)
      if (known) return known
      const src = this.groupNodes.get(id)!
      const n = new Group()
      n.name = this.getGroup(id)?.name ?? 'Group'
      src.outer.matrix.clone().multiply(src.inner.matrix).decompose(n.position, n.quaternion, n.scale)
      holder(this.parents.get(id)).add(n)
      made.set(id, n)
      return n
    }
    for (const o of this.objects) {
      const entry = this.meshes.get(o.id)
      if (!entry || !this.shown(entry.mesh) || !wanted(o.id)) continue
      const src = entry.mesh
      const look = this.fileMaterials(o, entry) as MeshStandardMaterial | MeshStandardMaterial[]
      // The pieces are the file's own: whoever writes it may change and dispose them.
      const pieces = !whole && Array.isArray(look) ? splitTiles(src.geometry, gridOf(o)) : [{ tile: 0, geometry: src.geometry }]
      const graph = entry.graph?.extras ?? []
      for (const p of pieces) {
        if (graph.length && !p.geometry.getAttribute('position').count) continue
        const m = new Mesh(p.geometry, this.exportMaterial(o, tileMaterial(look, p.tile)))
        m.name = pieces.length > 1 ? `${o.name} tile ${p.tile + 1}` : o.name
        m.userData.sxId = o.id
        m.position.copy(src.position)
        m.quaternion.copy(src.quaternion)
        m.scale.copy(src.scale)
        holder(this.parents.get(o.id)).add(m)
      }
      graph.forEach((x, i) => {
        const { look: worn, material } = this.pieceLook(o, entry, x), mat = this.exportMaterial(worn, material)
        let m: Mesh
        if (copies && x.part.copies && plainCopies(x.part)) {
          const many = new InstancedMesh(x.part.geometry, mat, x.part.copies.length / 16)
          many.instanceMatrix = new InstancedBufferAttribute(x.part.copies, 16)
          if (x.part.tints) many.instanceColor = new InstancedBufferAttribute(x.part.tints, 3)
          m = many
        } else {
          m = new Mesh(realized(x.part), mat)
          mat.vertexColors = !!m.geometry.getAttribute('color')
        }
        m.name = graph.length > 1 || pieces[0]?.geometry.getAttribute('position').count ? `${o.name} part ${i + 1}` : o.name
        m.userData.sxId = o.id
        src.matrix.clone().multiply(x.mesh.matrix).decompose(m.position, m.quaternion, m.scale)
        holder(this.parents.get(o.id)).add(m)
      })
    }
    g.scale.setScalar(0.01)
    g.updateMatrixWorld(true)
    return g
  }
}

/** Real glass for an exported material (pixels), which the view only blends. */
export interface ExportGlass {
  transmission: number
  ior: number
  thickness: number
  color: string
  distance: number
  opacity: number
}

export interface RenderRigData {
  width: number
  height: number
  /** World matrix (column-major, three.js order), vertical field of view in radians, clip range. */
  camera: { matrix: number[]; yfov: number; near: number; far: number }
  lights: {
    type: 'sun' | 'point' | 'spot' | 'area'
    color: [number, number, number]
    /** three.js units: lux for a sun, candela for points and spots, nits for an area. */
    intensity: number
    position: [number, number, number]
    target: [number, number, number]
    spread?: number
    angle?: number
    blend?: number
    width?: number
    height?: number
  }[]
  /** The surroundings: a flat colour, or `environment` (or the HDRI file) turned by `rotation` (three.js Euler, radians). */
  world: { color: number[]; strength: number; rotation: number[]; hdri?: string }
  /** The studio panorama the path tracer lights with (float RGBA, rows from the bottom), when there is one. */
  environment: Texture | null
  /** The canvas floor that takes the drop shadow: its depth and size, world pixels. */
  floor: { z: number; size: number; opacity: number } | null
}

export function isSceneLayer(scene: LayerScene | null | undefined): scene is SceneLayer {
  return scene instanceof SceneLayer
}

/** Restores a saved scene onto a layer loaded from an .sxp file. */
export function restoreScene(layer: Layer, data: unknown): void {
  layer.kind = '3d'
  layer.scene = new SceneLayer(layer, migrateScene(data))
}
