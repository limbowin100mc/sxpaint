// A 3D layer's scene: objects, lights and the 3D view camera. Units are
// document pixels; the camera is placed so the z = 0 plane lines up exactly
// with the canvas, so an object at doc (x, y) appears at (x, y).

import {
  AgXToneMapping, Box3, Color, DirectionalLight, Euler, Group, HemisphereLight, Matrix4, Mesh, MeshStandardMaterial,
  NeutralToneMapping, NoToneMapping, Object3D, PerspectiveCamera, PlaneGeometry, PointLight, Quaternion, Raycaster, RectAreaLight,
  Scene, ShadowMaterial, SpotLight, Vector2, Vector3,
  type BufferGeometry, type Material, type ToneMapping
} from 'three'
import { editor } from '../engine/editor'
import { newId } from '../engine/geom'
import { renderMode, type Layer, type LayerScene, type ScenePose, type SceneTransform } from '../engine/layer'
import { geometryKey, objectGeometry } from './build'
import { onManifold } from './manifold'
import { hasModifiers, modifiedGeometry, modifiedKey, type ModifierContext, mapCurve, scaleModifiers } from './modifiers'
import { renderHq, type HqLamp, type HqRig } from './hq'
import { presetByName } from './lighting'
import { migrateScene, SCENE_VERSION } from './migrate'
import { disposeMaterial, getEnvironment, getHdri, getRenderer, makeMaterial, materialKey, maxRenderSize, setEnvDiffuse } from './renderer'
import {
  DEFAULT_LIGHTING, DEFAULT_RENDER, STANDARD_RENDER,
  type GroupData, type LightData, type LightingState, type LightKind, type ModifierData, type ObjectData, type RenderSettings, type SceneData, type Vec3,
  type ViewState, type ViewTransform
} from './types'

const FOV = 28
const DEG = Math.PI / 180

interface MeshEntry {
  mesh: Mesh
  geoKey: string
  matKey: string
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
/** Passes for a posed frame (animation, turning icons), where many frames are rendered in a row. */
const POSED_SAMPLES = 32

function cleanRender(r: Partial<RenderSettings> | undefined, base: RenderSettings): RenderSettings {
  const n = (v: unknown, lo: number, hi: number, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d)
  return {
    quality: r?.quality === 'high' || r?.quality === 'standard' ? r.quality : base.quality,
    samples: Math.round(n(r?.samples, 8, 256, base.samples)),
    contact: n(r?.contact, 0, 1, base.contact),
    softness: n(r?.softness, 0, 30, base.softness),
    shadow: n(r?.shadow, 0, 1, base.shadow),
    bloom: n(r?.bloom, 0, 3, base.bloom),
    bloomRadius: n(r?.bloomRadius, 0, 1, base.bloomRadius),
    view: r?.view === 'neutral' || r?.view === 'agx' || r?.view === 'standard' ? r.view : base.view,
    exposure: n(r?.exposure, -4, 4, base.exposure)
  }
}

const TONE_MAPPING: Record<ViewTransform, ToneMapping> = { neutral: NeutralToneMapping, agx: AgXToneMapping, standard: NoToneMapping }

function copyGroup(g: GroupData): GroupData {
  return { ...g, position: { ...g.position }, pivot: { ...g.pivot }, rotation: { ...g.rotation } }
}

function copyLight(l: LightData): LightData {
  return { ...l, position: { ...l.position }, target: { ...l.target } }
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
    deform: o.deform && { ...o.deform },
    pattern: o.pattern && { ...o.pattern },
    surface: o.surface && { ...o.surface },
    modifiers: o.modifiers && copyModifiers(o.modifiers),
    curve: o.curve && { ...o.curve, points: o.curve.points.map((p) => ({ ...p, in: p.in && { ...p.in }, out: p.out && { ...p.out } })) }
  }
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
  view: ViewState = { yaw: 0, pitch: 0 }
  /** A scene made from scratch renders in high quality; one loaded from an older file keeps the render it was made with. */
  renderSettings: RenderSettings = { ...DEFAULT_RENDER }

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
  /**
   * Casts the drop shadows only (intensity 0 adds no light). Kept high and in
   * front so shadows stay short and grounded, like Paint 3D, even when the
   * key light is low (sunset, noir).
   */
  private shadowLight = new DirectionalLight(0xffffff, 0)
  private shadowPlane: Mesh<PlaneGeometry, ShadowMaterial>
  private meshes = new Map<string, MeshEntry>()
  private groupNodes = new Map<string, GroupEntry>()
  /** Each object's and group's parent group, after dropping parents that are missing or would make a loop. */
  private parents = new Map<string, string>()
  /** Light objects live outside `root`, so they stay put when a pose turns the objects. */
  private lamps = new Group()
  private lightNodes = new Map<string, LightEntry>()
  private boxCache = new Map<string, { key: string; box: DocBox }>()
  private frame = 0
  private disposed = false
  /** Problems with modifier steps that were left out, by object. */
  private issues = new Map<string, string[]>()
  private stopManifold: () => void = () => {}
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
        this.docToWorld(o.position.x, o.position.y, o.position.z),
        new Quaternion().setFromEuler(new Euler(o.rotation.x, o.rotation.y, o.rotation.z, 'XYZ')),
        new Vector3(1, 1, 1)
      )
      return this.parentFrame(id).multiply(local)
    }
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
    this.scene.add(this.root, this.hemi, this.key, this.key.target, this.fill, this.fill.target, this.shadowLight, this.shadowLight.target)
    this.scene.add(this.rim, this.rim.target, this.dome, this.dome.target, this.lamps)
    for (const light of [this.key, this.dome]) {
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
  }

  /** Modifier steps of the object that were left out, and why. */
  modifierIssues(id: string): string[] {
    return this.issues.get(id) ?? []
  }

  /** Where an object's modifiers work: its groups, position and turn, without its size (pixels, three.js axes). */
  trueFrame(id: string): Matrix4 {
    return this.modCtx.trueFrame(id)
  }

  /** A node's frame in the scene: an object's mesh (size included), a group's children's coordinates. */
  nodeMatrix(id: string): Matrix4 | null {
    return this.worldMatrix(id)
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
    const target = new Vector3(v.panX ?? 0, -(v.panY ?? 0), 0)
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
    this.objects = (data.objects ?? []).map(copyObject)
    this.groups = (data.groups ?? []).filter((g) => g.id && g.position && g.pivot && g.rotation).map((g) => copyGroup({ ...g, scale: g.scale > 0 ? g.scale : 1 }))
    this.lights = (data.lights ?? []).filter((l) => l.id && l.kind).map((l) => cleanLight(l))
    this.lighting = { ...DEFAULT_LIGHTING, ...(data.lighting ?? {}) }
    this.view = { ...(data.view ?? {}), yaw: data.view?.yaw ?? 0, pitch: data.view?.pitch ?? 0 }
    this.renderSettings = cleanRender(data.render, STANDARD_RENDER)
  }

  serialize(): SceneData {
    return {
      version: Math.max(SCENE_VERSION, this.loadedVersion),
      objects: this.objects.map(copyObject),
      ...(this.groups.length ? { groups: this.groups.map(copyGroup) } : {}),
      ...(this.lights.length ? { lights: this.lights.map(copyLight) } : {}),
      lighting: { ...this.lighting, ...(this.lighting.hdri ? { hdri: { ...this.lighting.hdri } } : {}) },
      view: { ...this.view },
      render: { ...this.renderSettings }
    }
  }

  /** Undo snapshot: objects, groups, lights, lighting and render settings, but not the 3D view. */
  snapshot(): string {
    return JSON.stringify({ objects: this.objects, groups: this.groups, lights: this.lights, lighting: this.lighting, render: this.renderSettings })
  }

  load(snapshot: string): void {
    const s = JSON.parse(snapshot) as Pick<SceneData, 'objects' | 'groups' | 'lights' | 'lighting' | 'render'>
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
    for (const g of data.groups ?? []) ids.set(g.id, newId('grp'))
    const parent = (p?: string): string | undefined => (p ? ids.get(p) : undefined)
    data.objects = data.objects.map((o) => ({
      ...o,
      id: ids.get(o.id)!,
      parent: parent(o.parent),
      ...(o.modifiers ? { modifiers: o.modifiers.map((m) => ({ ...m, id: newId('mod'), ...(m.object ? { object: ids.get(m.object) ?? m.object } : {}) })) } : {})
    }))
    data.groups = data.groups?.map((g) => ({ ...g, id: ids.get(g.id)!, parent: parent(g.parent) }))
    data.lights = data.lights?.map((l) => ({ ...l, id: newId('light') }))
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
      return { ...g, position: { x: p.x, y: p.y, z: g.position.z * ks }, pivot: { x: q0.x, y: q0.y, z: g.pivot.z * ks }, rotation: { x: rx, y: ry, z: rz } }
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
    this.objects.push(copyObject(o))
    this.syncMeshes()
    this.requestRender()
  }

  updateObject(id: string, patch: Partial<ObjectData>): void {
    const o = this.getObject(id)
    if (!o) return
    Object.assign(o, patch)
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

  setView(patch: Partial<ViewState>): void {
    this.view = { ...this.view, ...patch }
    const v = this.view
    v.pitch = Math.max(-85, Math.min(85, v.pitch))
    if (v.zoom !== undefined) v.zoom = Math.max(0.05, Math.min(20, v.zoom))
    if (v.lens !== undefined) v.lens = Math.max(8, Math.min(2000, v.lens))
    // Values at their defaults aren't stored, so a reset view saves as it always did.
    if (v.zoom === 1) delete v.zoom
    if (v.panX === 0) delete v.panX
    if (v.panY === 0) delete v.panY
    if (v.roll === 0) delete v.roll
    this.boxCache.clear()
    this.updateCamera()
    this.syncLights()
    this.requestRender()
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
    const seen = new Set<string>()
    for (const o of this.objects) {
      seen.add(o.id)
      const geoKey = hasModifiers(o) ? `mod|${modifiedKey(o, this.modCtx)}` : geometryKey(o)
      const matKey = materialKey(o)
      let entry = this.meshes.get(o.id)
      if (!entry) {
        const mesh = new Mesh(this.buildGeometry(o), makeMaterial(o))
        mesh.castShadow = true
        mesh.receiveShadow = true
        mesh.userData.objectId = o.id
        entry = { mesh, geoKey, matKey }
        this.meshes.set(o.id, entry)
      } else {
        if (entry.geoKey !== geoKey) {
          this.releaseGeometry(entry.mesh.geometry)
          entry.mesh.geometry = this.buildGeometry(o)
          entry.geoKey = geoKey
        }
        if (entry.matKey !== matKey) {
          disposeMaterial(entry.mesh.material as Material)
          entry.mesh.material = makeMaterial(o)
          entry.matKey = matKey
        }
      }
      const m = entry.mesh
      m.position.copy(this.docToWorld(o.position.x, o.position.y, o.position.z))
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
      this.releaseGeometry(entry.mesh.geometry)
      disposeMaterial(entry.mesh.material as Material)
      this.meshes.delete(id)
    }
    // Draw order follows the object list (later objects on top when equal depth).
    this.objects.forEach((o, i) => {
      const e = this.meshes.get(o.id)
      if (e) e.mesh.renderOrder = i
    })
    this.root.updateMatrixWorld(true)
    this.boxCache.clear()
    this.syncShadowPlane()
  }

  /** false when the three.js node or anything above it is hidden. */
  private shown(n: Object3D): boolean {
    for (let x: Object3D | null = n; x && x !== this.scene; x = x.parent) if (!x.visible) return false
    return true
  }

  private buildGeometry(o: ObjectData): BufferGeometry {
    if (!hasModifiers(o)) {
      this.issues.delete(o.id)
      return objectGeometry(o)
    }
    const { geometry, issues } = modifiedGeometry(o, this.modCtx)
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
    for (const [id, entry] of this.lightNodes) {
      if (seen.has(id)) continue
      this.disposeLamp(entry)
      this.lightNodes.delete(id)
    }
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
    if (this.frame || this.disposed) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.render()
    })
  }

  /**
   * Renders into the layer canvas. A high-quality scene shows a quick preview
   * at once, so dragging stays smooth, and the full render follows as soon as
   * the scene has been left alone for a moment (or when the picture is needed:
   * see settle).
   */
  render(): void {
    if (this.disposed) return
    if (this.frame) {
      cancelAnimationFrame(this.frame)
      this.frame = 0
    }
    this.drawInto(this.layer.ctx, 0)
    this.layer.touch()
    editor.layerPixelsChanged()
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = null
    this.stale = this.renderSettings.quality === 'high' && this.objects.length > 0
    if (this.stale) this.settleTimer = window.setTimeout(() => this.settle(), SETTLE_DELAY)
  }

  /** Finishes a pending high-quality render now. Exports and saves call this, so they never get a preview. */
  settle(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = null
    if (!this.stale || this.disposed) return
    this.stale = false
    this.drawInto(this.layer.ctx, this.renderSettings.samples)
    this.layer.touch()
    editor.layerPixelsChanged()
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
    return out
  }

  /**
   * Renders the scene and copies it into a 2D context the size of the canvas.
   * `samples` above 0 asks for the high-quality render with that many passes.
   */
  private drawInto(ctx: CanvasRenderingContext2D, samples: number): void {
    const r = getRenderer()
    const cw = ctx.canvas.width, ch = ctx.canvas.height
    if (!r) {
      ctx.clearRect(0, 0, cw, ch)
      return
    }
    const scale = Math.min(1, maxRenderSize() / Math.max(this.width, this.height))
    const rw = Math.max(1, Math.round(this.width * scale)), rh = Math.max(1, Math.round(this.height * scale))
    const size = r.getSize(new Vector2())
    if (size.x !== rw || size.y !== rh) r.setSize(rw, rh, false)
    const preset = presetByName(this.lighting.preset)
    const hdri = this.lighting.hdri
    const maps = hdri ? getHdri(hdri.path, () => this.requestRender()) : null
    this.scene.environment = maps?.env ?? getEnvironment(preset.envKind ?? 'room')
    setEnvDiffuse(maps ? 1 : (preset.envDiffuse ?? 1))
    r.toneMapping = TONE_MAPPING[this.renderSettings.view]
    r.toneMappingExposure = preset.exposure * 2 ** this.renderSettings.exposure
    const background = hdri?.background && maps ? maps.map : null
    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    ctx.filter = 'none'
    ctx.clearRect(0, 0, cw, ch)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    const fine = samples > 0 && this.renderSettings.quality === 'high' && this.objects.length > 0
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
    if (!fine || !renderHq(r, this.rig(), rw, rh, this.renderSettings, samples)) {
      this.scene.background = background
      r.render(this.scene, this.camera)
      this.scene.background = null
    }
    ctx.drawImage(r.domElement, 0, 0, rw, rh, 0, 0, cw, ch)
    ctx.restore()
  }

  /**
   * Renders a temporary pose into `out`. `spin` is Motion's turntable (every
   * object turned in place about the vertical axis); `orbit` turns the scene
   * as one piece, which is what a compound object like a tile with a glyph
   * needs.
   */
  renderPosed(out: HTMLCanvasElement, pose: ScenePose): void {
    if (this.disposed) return
    const ctx = out.getContext('2d')
    if (!ctx) return
    const saved: [Object3D, Vector3, Quaternion, Vector3, boolean][] = []
    const savedMats: [MeshStandardMaterial, number, boolean, boolean][] = []
    const keep = (node: Object3D): void => {
      if (!saved.some((s) => s[0] === node)) saved.push([node, node.position.clone(), node.quaternion.clone(), node.scale.clone(), node.visible])
    }
    const fade = (mesh: Mesh, k: number): void => {
      const mat = mesh.material as MeshStandardMaterial
      if (!savedMats.some((m) => m[0] === mat)) savedMats.push([mat, mat.opacity, mat.transparent, mat.depthWrite])
      const op = Math.max(0, Math.min(1, mat.opacity * k))
      mat.opacity = op
      mat.transparent = op < 0.999
      mat.depthWrite = op > 0.5
    }
    const anim = pose.anim
    let savedLighting: LightingState | null = null
    let savedView: ViewState | null = null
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
        if (a.opacity !== undefined) {
          const mat = mesh.material as MeshStandardMaterial
          savedMats.push([mat, mat.opacity, mat.transparent, mat.depthWrite])
          const op = Math.max(0, Math.min(1, a.opacity))
          mat.opacity = op
          mat.transparent = op < 0.999
          mat.depthWrite = op > 0.5
          mesh.visible = op > 0.001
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
      if (v.camera_yaw !== undefined || v.camera_pitch !== undefined || v.camera_zoom !== undefined) {
        savedView = { ...this.view }
        this.view = { yaw: v.camera_yaw ?? this.view.yaw, pitch: Math.max(-85, Math.min(85, v.camera_pitch ?? this.view.pitch)) }
        this.zoom = Math.max(0.05, v.camera_zoom ?? 1)
        this.updateCamera()
      }
      if (savedLighting || savedView) this.syncLights()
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
    try {
      // Exports get the full render; live playback gets the quick one.
      this.drawInto(ctx, (pose.final ?? renderMode.final) ? Math.min(this.renderSettings.samples, POSED_SAMPLES) : 0)
    } finally {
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
      if (savedLighting) this.lighting = savedLighting
      if (savedView) {
        this.view = savedView
        this.zoom = 1
        this.updateCamera()
      }
      if (savedLighting || savedView) this.syncLights()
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
    this.stopManifold()
    if (this.frame) cancelAnimationFrame(this.frame)
    if (this.settleTimer) clearTimeout(this.settleTimer)
    for (const { mesh } of this.meshes.values()) {
      this.releaseGeometry(mesh.geometry)
      disposeMaterial(mesh.material as Material)
    }
    this.meshes.clear()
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
    ray.setFromCamera(new Vector2((x / this.width) * 2 - 1, -((y / this.height) * 2 - 1)), this.camera)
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
    const v = new Vector3()
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    const total = meshes.reduce((n, m) => n + m.geometry.getAttribute('position').count, 0)
    const step = Math.max(1, Math.floor(total / 8000))
    for (const mesh of meshes) {
      const pos = mesh.geometry.getAttribute('position')
      for (let i = 0; i < pos.count; i += step) {
        v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld).project(this.camera)
        const p = this.ndcToDoc(v)
        if (p.x < x0) x0 = p.x
        if (p.x > x1) x1 = p.x
        if (p.y < y0) y0 = p.y
        if (p.y > y1) y1 = p.y
      }
    }
    const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    this.boxCache.set(id, { key: '', box })
    return box
  }

  /** A group of the scene's meshes in metres (1 px = 1 cm), for GLB export. */
  exportGroup(): Group {
    const g = new Group()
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
      if (!entry || !this.shown(entry.mesh)) continue
      const src = entry.mesh
      const mat = (src.material as MeshStandardMaterial).clone()
      const m = new Mesh(src.geometry, mat)
      m.name = o.name
      m.position.copy(src.position)
      m.quaternion.copy(src.quaternion)
      m.scale.copy(src.scale)
      holder(this.parents.get(o.id)).add(m)
    }
    g.scale.setScalar(0.01)
    g.updateMatrixWorld(true)
    return g
  }
}

export function isSceneLayer(scene: LayerScene | null | undefined): scene is SceneLayer {
  return scene instanceof SceneLayer
}

/** Restores a saved scene onto a layer loaded from an .sxp file. */
export function restoreScene(layer: Layer, data: unknown): void {
  layer.kind = '3d'
  layer.scene = new SceneLayer(layer, migrateScene(data))
}
