// The edges, points and picked faces of the model being edited, drawn on the
// graphics card: hidden where the scene is in front of them, and as quick for
// a hundred thousand faces as for six.

import { BufferAttribute, BufferGeometry, Color, DoubleSide, LineSegments, Mesh, MeshBasicMaterial, Points, Scene, ShaderMaterial, Vector2, Vector3, type Matrix4, type OrthographicCamera, type PerspectiveCamera, type WebGLRenderer } from 'three'
import type { EditSelection } from '../edit-ops'
import type { EditCache } from '../mesh-tool'
import { faceStarts, polyEdges, type PolyMesh } from '../poly'
import type { SceneLayer } from '../scene-layer'

/** Drawn a touch nearer than it is, so a model never covers its own edges. */
const VERTEX = /* glsl */ `
uniform float uNear, uSize;
void main() {
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position.z -= uNear * gl_Position.w;
  gl_PointSize = uSize;
}`
const FLAT = /* glsl */ `
uniform vec3 uInk;
uniform float uAlpha;
uniform bool uDot;
void main() {
  if (uDot && length(gl_PointCoord - 0.5) > 0.5) discard;
  gl_FragColor = vec4(uInk, uAlpha);
}`

const ink = (hex: string, near: number, alpha = 1): ShaderMaterial => new ShaderMaterial({
  vertexShader: VERTEX, fragmentShader: FLAT, transparent: true, depthWrite: false, side: DoubleSide, toneMapped: false,
  uniforms: { uInk: { value: hexOf(hex) }, uAlpha: { value: alpha }, uNear: { value: near }, uSize: { value: 1 }, uDot: { value: false } }
})
/** As written, whatever colours the renderer works in. */
const hexOf = (hex: string): Color => new Color().setRGB(...([1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number]))

export interface Edited {
  cache: EditCache
  mesh: PolyMesh
  sel: EditSelection
}

export class Wires {
  /** Fills only the depth, a touch further back on slopes. */
  private solid = new MeshBasicMaterial({ side: DoubleSide, colorWrite: false, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 2 })
  private face = new Mesh(new BufferGeometry(), ink('#ff9d2e', 1e-5, 0.3))
  private edge = new LineSegments(new BufferGeometry(), ink('#0c0c0c', 2e-5, 0.85))
  private lit = new LineSegments(new BufferGeometry(), ink('#ffa63d', 3e-5))
  private dots = new Points(new BufferGeometry(), ink('#0c0c0c', 4e-5))
  private litDots = new Points(new BufferGeometry(), ink('#ffb04d', 5e-5))
  private all = [this.face, this.edge, this.lit, this.dots, this.litDots]
  private stage = new Scene()
  private mesh: PolyMesh | null = null
  private verts: Uint32Array | null = null
  private edges: Uint32Array = new Uint32Array(0)
  private sel: EditSelection | null = null
  private pos = new BufferAttribute(new Float32Array(0), 3)
  /** How long an edge is, on the whole. */
  private span = 1

  constructor() {
    for (const o of this.all) {
      o.frustumCulled = false
      o.matrixAutoUpdate = false
      this.stage.add(o)
    }
    this.all.forEach((o, i) => { o.renderOrder = i })
    for (const d of [this.dots, this.litDots]) (d.material as ShaderMaterial).uniforms.uDot.value = true
  }

  private list(o: { geometry: BufferGeometry; visible: boolean }, list: Uint32Array): void {
    o.geometry.dispose()
    o.geometry = new BufferGeometry()
    o.geometry.setAttribute('position', this.pos)
    o.geometry.setIndex(new BufferAttribute(list, 1))
    o.visible = list.length > 0
  }

  private build(e: Edited): void {
    const { mesh, sel, cache } = e
    const moved = mesh !== this.mesh, faces = mesh.verts !== this.verts
    if (moved) this.pos = new BufferAttribute(mesh.pos, 3)
    if (faces) {
      if (mesh.verts === cache.mesh.verts) this.edges = cache.edges
      else {
        const p = polyEdges(mesh)
        this.edges = new Uint32Array(p.count * 2)
        for (let i = 0; i < p.count; i++) this.edges.set([p.a[i], p.b[i]], i * 2)
      }
    }
    const picked = moved || sel !== this.sel && !(sel.verts.size === 0 && sel.faces.size === 0 && this.sel?.verts.size === 0 && this.sel.faces.size === 0)
    if (moved) {
      let long = 0, n = 0
      const p = mesh.pos, g = this.edges, by = 2 * Math.ceil(g.length / 4000)
      for (let i = 0; i + 1 < g.length; i += by, n++) long += Math.hypot(p[g[i] * 3] - p[g[i + 1] * 3], p[g[i] * 3 + 1] - p[g[i + 1] * 3 + 1], p[g[i] * 3 + 2] - p[g[i + 1] * 3 + 2])
      this.span = long / Math.max(1, n)
      this.list(this.edge, this.edges)
      this.list(this.dots, Uint32Array.from({ length: mesh.pos.length / 3 }, (_, i) => i))
    }
    if (picked) {
      const lit: number[] = [], tris: number[] = [], starts = faceStarts(mesh)
      if (sel.verts.size > 1) for (let i = 0; i < this.edges.length; i += 2) if (sel.verts.has(this.edges[i]) && sel.verts.has(this.edges[i + 1])) lit.push(this.edges[i], this.edges[i + 1])
      for (const f of sel.faces) for (let c = starts[f] + 1; c + 1 < starts[f + 1]; c++) tris.push(mesh.verts[starts[f]], mesh.verts[c], mesh.verts[c + 1])
      this.list(this.lit, Uint32Array.from(lit))
      this.list(this.face, Uint32Array.from(tris))
      this.list(this.litDots, Uint32Array.from(sel.verts))
    }
    this.mesh = mesh
    this.verts = mesh.verts
    this.sel = sel
  }

  /** On nothing, into the renderer's canvas, which the caller sized. */
  draw(r: WebGLRenderer, scene: SceneLayer, cam: PerspectiveCamera | OrthographicCamera, e: Edited, toWorld: Matrix4, points: boolean, dpr: number): void {
    this.build(e)
    const auto = r.autoClear, clear = r.getClearColor(new Color()), alpha = r.getClearAlpha(), size = r.getSize(new Vector2())
    try {
      r.setRenderTarget(null)
      r.setViewport(0, 0, size.x, size.y)
      r.setClearColor(0x000000, 0)
      r.clear(true, true, true)
      r.autoClear = false
      scene.drawFree(r, cam, { plain: this.solid, still: true })
      for (const o of this.all) {
        o.matrix.copy(toWorld)
        o.updateMatrixWorld(true)
      }
      const shown = this.all.map((o) => o.visible)
      this.dots.visible &&= points
      this.litDots.visible &&= points
      // Edges that crowd together let the model through instead of blackening it.
      const mid = new Vector3().fromArray(e.mesh.pos).applyMatrix4(toWorld).applyMatrix4(cam.matrixWorldInverse), away = 'isPerspectiveCamera' in cam ? Math.max(1e-6, -mid.z) : 1
      const px = (this.span * toWorld.getMaxScaleOnAxis() * cam.projectionMatrix.elements[5] * size.y) / 2 / away / dpr
      ;(this.edge.material as ShaderMaterial).uniforms.uAlpha.value = Math.max(0.1, Math.min(0.85, px / 10))
      if (px < 5) this.dots.visible = false
      ;(this.dots.material as ShaderMaterial).uniforms.uSize.value = 5 * dpr
      ;(this.litDots.material as ShaderMaterial).uniforms.uSize.value = 7 * dpr
      r.render(this.stage, cam)
      this.all.forEach((o, i) => { o.visible = shown[i] })
    } finally {
      r.autoClear = auto
      r.setClearColor(clear, alpha)
    }
  }

  dispose(): void {
    this.solid.dispose()
    for (const o of this.all) {
      o.geometry.dispose()
      ;(o.material as ShaderMaterial).dispose()
    }
  }
}
