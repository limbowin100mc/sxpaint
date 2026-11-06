// A 3D layer's scene: objects, lights and the 3D view camera. Units are
// document pixels; the camera is placed so the z = 0 plane lines up exactly
// with the canvas, so an object at doc (x, y) appears at (x, y).

import {
  Box3, Color, DirectionalLight, Euler, Group, HemisphereLight, Mesh, MeshStandardMaterial,
  PerspectiveCamera, PlaneGeometry, Quaternion, Raycaster, Scene, ShadowMaterial, Vector2, Vector3,
  type BufferGeometry, type Material
} from 'three'
import { editor } from '../engine/editor'
import { newId } from '../engine/geom'
import type { Layer, LayerScene, SceneTransform } from '../engine/layer'
import { doodleGeometry, primitiveGeometry } from './geometry'
import { presetByName } from './lighting'
import { getEnvironment, getRenderer, makeMaterial, maxRenderSize } from './renderer'
import {
  DEFAULT_LIGHTING, type LightingState, type ObjectData, type SceneData, type ViewState
} from './types'

const FOV = 28
const DEG = Math.PI / 180

interface MeshEntry {
  mesh: Mesh
  geoKey: string
  matKey: string
}

export interface DocBox {
  x: number
  y: number
  w: number
  h: number
}

function geometryKey(o: ObjectData): string {
  if (o.shape !== 'doodle') return o.shape
  const pts = o.points ?? []
  let hash = 0
  for (const p of pts) hash = (hash * 31 + Math.round(p.x * 10) * 7 + Math.round(p.y * 10)) | 0
  return `doodle:${o.edge ?? 'soft'}:${pts.length}:${hash}`
}

function copyObject(o: ObjectData): ObjectData {
  return {
    ...o,
    position: { ...o.position },
    rotation: { ...o.rotation },
    size: { ...o.size },
    points: o.points?.map((p) => ({ ...p }))
  }
}

export class SceneLayer implements LayerScene {
  layer: Layer
  width: number
  height: number
  objects: ObjectData[] = []
  lighting: LightingState = { ...DEFAULT_LIGHTING }
  view: ViewState = { yaw: 0, pitch: 0 }

  private scene = new Scene()
  private root = new Group()
  private camera = new PerspectiveCamera(FOV, 1, 1, 10)
  private hemi = new HemisphereLight()
  private key = new DirectionalLight()
  private fill = new DirectionalLight()
  /**
   * Casts the drop shadows only (intensity 0 adds no light). Kept high and in
   * front so shadows stay short and grounded, like Paint 3D, even when the
   * key light is low (sunset, noir).
   */
  private shadowLight = new DirectionalLight(0xffffff, 0)
  private shadowPlane: Mesh<PlaneGeometry, ShadowMaterial>
  private meshes = new Map<string, MeshEntry>()
  private boxCache = new Map<string, { key: string; box: DocBox }>()
  private frame = 0
  private disposed = false

  constructor(layer: Layer, data?: SceneData) {
    this.layer = layer
    this.width = layer.width
    this.height = layer.height
    this.scene.add(this.root, this.hemi, this.key, this.key.target, this.fill, this.fill.target, this.shadowLight, this.shadowLight.target)
    this.shadowPlane = new Mesh(new PlaneGeometry(1, 1), new ShadowMaterial({ opacity: 0.22 }))
    this.shadowPlane.receiveShadow = true
    this.scene.add(this.shadowPlane)
    this.shadowLight.shadow.mapSize.set(2048, 2048)
    this.shadowLight.shadow.bias = -0.0005
    this.shadowLight.shadow.normalBias = 1.5
    if (data) this.applyData(data)
    this.syncAll()
    this.requestRender()
  }

  // ── Camera & coordinates ────────────────────────────────────────────────

  /** Camera distance at which the z = 0 plane fills the canvas exactly. */
  get distance(): number {
    return this.height / 2 / Math.tan((FOV * DEG) / 2)
  }

  private updateCamera(): void {
    const d = this.distance
    const yaw = this.view.yaw * DEG, pitch = Math.max(-85, Math.min(85, this.view.pitch)) * DEG
    const cam = this.camera
    cam.fov = FOV
    cam.aspect = this.width / this.height
    cam.near = Math.max(1, d * 0.02)
    cam.far = d * 8
    cam.position.set(d * Math.sin(yaw) * Math.cos(pitch), d * Math.sin(pitch), d * Math.cos(yaw) * Math.cos(pitch))
    cam.up.set(0, 1, 0)
    cam.lookAt(0, 0, 0)
    cam.updateProjectionMatrix()
    cam.updateMatrixWorld(true)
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
    this.objects = (data.objects ?? []).map(copyObject)
    this.lighting = { ...DEFAULT_LIGHTING, ...(data.lighting ?? {}) }
    this.view = { yaw: data.view?.yaw ?? 0, pitch: data.view?.pitch ?? 0 }
  }

  serialize(): SceneData {
    return {
      version: 1,
      objects: this.objects.map(copyObject),
      lighting: { ...this.lighting },
      view: { ...this.view }
    }
  }

  /** Undo snapshot: objects and lighting, but not the 3D view angle. */
  snapshot(): string {
    return JSON.stringify({ objects: this.objects, lighting: this.lighting })
  }

  load(snapshot: string): void {
    const s = JSON.parse(snapshot) as Pick<SceneData, 'objects' | 'lighting'>
    this.objects = s.objects.map(copyObject)
    this.lighting = { ...DEFAULT_LIGHTING, ...s.lighting }
    this.syncAll()
    this.render()
  }

  clone(target: Layer): SceneLayer {
    const data = this.serialize()
    data.objects = data.objects.map((o) => ({ ...o, id: newId('obj') }))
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
      return {
        ...o,
        position: { x: p.x, y: p.y, z: o.position.z * ks },
        rotation: { x: e.x, y: e.y, z: e.z },
        size: { w: o.size.w * t.scaleX, h: o.size.h * t.scaleY, d: o.size.d * ks },
        points: o.points?.map((pt) => ({
          x: pt.x * t.scaleX * (t.mirrorX ? -1 : 1),
          y: pt.y * t.scaleY * (t.mirrorY ? -1 : 1)
        }))
      }
    })
    return new SceneLayer(this.layer, data)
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

  setView(patch: Partial<ViewState>): void {
    this.view = { ...this.view, ...patch }
    this.view.pitch = Math.max(-85, Math.min(85, this.view.pitch))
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

  private syncMeshes(): void {
    const seen = new Set<string>()
    for (const o of this.objects) {
      seen.add(o.id)
      const geoKey = geometryKey(o)
      const matKey = `${o.color}|${o.finish}`
      let entry = this.meshes.get(o.id)
      if (!entry) {
        const mesh = new Mesh(this.buildGeometry(o), makeMaterial(o.color, o.finish))
        mesh.castShadow = true
        mesh.receiveShadow = true
        mesh.userData.objectId = o.id
        this.root.add(mesh)
        entry = { mesh, geoKey, matKey }
        this.meshes.set(o.id, entry)
      } else {
        if (entry.geoKey !== geoKey) {
          this.releaseGeometry(entry.mesh.geometry)
          entry.mesh.geometry = this.buildGeometry(o)
          entry.geoKey = geoKey
        }
        if (entry.matKey !== matKey) {
          ;(entry.mesh.material as Material).dispose()
          entry.mesh.material = makeMaterial(o.color, o.finish)
          entry.matKey = matKey
        }
      }
      const m = entry.mesh
      m.position.copy(this.docToWorld(o.position.x, o.position.y, o.position.z))
      m.rotation.set(o.rotation.x, o.rotation.y, o.rotation.z, 'XYZ')
      m.scale.set(Math.max(0.5, o.size.w), Math.max(0.5, o.size.h), Math.max(0.5, o.size.d))
    }
    for (const [id, entry] of this.meshes) {
      if (seen.has(id)) continue
      this.root.remove(entry.mesh)
      this.releaseGeometry(entry.mesh.geometry)
      ;(entry.mesh.material as Material).dispose()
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

  private buildGeometry(o: ObjectData): BufferGeometry {
    if (o.shape === 'doodle') {
      const pts = o.points && o.points.length >= 3 ? o.points : [{ x: -50, y: -50 }, { x: 50, y: -50 }, { x: 0, y: 50 }]
      return doodleGeometry(pts, o.edge ?? 'soft')
    }
    return primitiveGeometry(o.shape)
  }

  private releaseGeometry(g: BufferGeometry): void {
    if (!g.userData.shared) g.dispose()
  }

  private syncShadowPlane(): void {
    const plane = this.shadowPlane
    plane.visible = this.lighting.shadows && this.objects.length > 0
    if (!plane.visible) return
    let back = 0
    const box = new Box3()
    for (const { mesh } of this.meshes.values()) {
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

    this.scene.environmentIntensity = p.env * (0.5 + 0.5 * k)
    this.syncShadowPlane()
  }

  // ── Rendering ───────────────────────────────────────────────────────────

  requestRender(): void {
    if (this.frame || this.disposed) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.render()
    })
  }

  render(): void {
    if (this.disposed) return
    if (this.frame) {
      cancelAnimationFrame(this.frame)
      this.frame = 0
    }
    const r = getRenderer()
    const ctx = this.layer.ctx
    const cw = this.layer.canvas.width, ch = this.layer.canvas.height
    if (!r) {
      ctx.clearRect(0, 0, cw, ch)
      this.layer.touch()
      editor.layerPixelsChanged()
      return
    }
    const scale = Math.min(1, maxRenderSize() / Math.max(this.width, this.height))
    const rw = Math.max(1, Math.round(this.width * scale)), rh = Math.max(1, Math.round(this.height * scale))
    const size = r.getSize(new Vector2())
    if (size.x !== rw || size.y !== rh) r.setSize(rw, rh, false)
    this.scene.environment = getEnvironment()
    r.toneMappingExposure = presetByName(this.lighting.preset).exposure
    r.render(this.scene, this.camera)
    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    ctx.clearRect(0, 0, cw, ch)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(r.domElement, 0, 0, rw, rh, 0, 0, cw, ch)
    ctx.restore()
    this.layer.touch()
    editor.layerPixelsChanged()
  }

  resize(width: number, height: number): void {
    this.width = Math.max(1, Math.round(width))
    this.height = Math.max(1, Math.round(height))
    this.syncAll()
  }

  dispose(): void {
    this.disposed = true
    if (this.frame) cancelAnimationFrame(this.frame)
    for (const { mesh } of this.meshes.values()) {
      this.releaseGeometry(mesh.geometry)
      ;(mesh.material as Material).dispose()
    }
    this.meshes.clear()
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
    const hits = ray.intersectObjects(this.root.children, false)
    const hit = hits[0]?.object
    return hit ? (hit.userData.objectId as string) : null
  }

  /** Screen-aligned bounding box of an object, in document pixels. */
  projectedBox(id: string): DocBox | null {
    const o = this.getObject(id)
    const entry = this.meshes.get(id)
    if (!o || !entry) return null
    const key = `${geometryKey(o)}|${JSON.stringify(o.position)}|${JSON.stringify(o.rotation)}|${JSON.stringify(o.size)}|${this.view.yaw},${this.view.pitch}|${this.width}x${this.height}`
    const cached = this.boxCache.get(id)
    if (cached && cached.key === key) return cached.box
    const mesh = entry.mesh
    mesh.updateMatrixWorld(true)
    const pos = mesh.geometry.getAttribute('position')
    const v = new Vector3()
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    const step = Math.max(1, Math.floor(pos.count / 4000))
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld).project(this.camera)
      const p = this.ndcToDoc(v)
      if (p.x < x0) x0 = p.x
      if (p.x > x1) x1 = p.x
      if (p.y < y0) y0 = p.y
      if (p.y > y1) y1 = p.y
    }
    const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    this.boxCache.set(id, { key, box })
    return box
  }

  /** A group of the scene's meshes in metres (1 px = 1 cm), for GLB export. */
  exportGroup(): Group {
    const g = new Group()
    for (const o of this.objects) {
      const entry = this.meshes.get(o.id)
      if (!entry) continue
      const src = entry.mesh
      const mat = (src.material as MeshStandardMaterial).clone()
      const m = new Mesh(src.geometry, mat)
      m.name = o.name
      m.position.copy(src.position)
      m.quaternion.copy(src.quaternion)
      m.scale.copy(src.scale)
      g.add(m)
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
  const d = data as Partial<SceneData> | null
  layer.kind = '3d'
  layer.scene = new SceneLayer(layer, {
    version: 1,
    objects: Array.isArray(d?.objects) ? d!.objects : [],
    lighting: { ...DEFAULT_LIGHTING, ...(d?.lighting ?? {}) },
    view: { yaw: d?.view?.yaw ?? 0, pitch: d?.view?.pitch ?? 0 }
  })
}
