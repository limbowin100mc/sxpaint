// The faces of a flat layout, drawn on the graphics card, so a model of a
// hundred thousand faces moves about as freely as a box does.

import { BufferAttribute, BufferGeometry, Color, DoubleSide, LineSegments, Mesh, OrthographicCamera, Points, Scene, ShaderMaterial, Sphere, Vector2, Vector3, type WebGLRenderer } from 'three'
import type { EditSelection } from '../edit-ops'
import { faceStarts, type PolyMesh } from '../poly'

const VERTEX = /* glsl */ `
uniform vec3 uView;
uniform vec2 uSize, uShift;
uniform float uDot;
void main() {
  vec2 p = (uView.xy + position.xy * uView.z + uShift) / uSize * 2.0 - 1.0;
  gl_Position = vec4(p.x, -p.y, 0.0, 1.0);
  gl_PointSize = uDot;
}`
const FLAT = /* glsl */ `
uniform vec4 uInk;
uniform float uDot;
void main() {
  if (uDot > 1.0 && length(gl_PointCoord - 0.5) > 0.5) discard;
  gl_FragColor = vec4(uInk.rgb * uInk.a, uInk.a);
}`

export interface FlatLook {
  /** Where the layout's 0 is in the window, and how many pixels 1 is. */
  x: number
  y: number
  k: number
  width: number
  height: number
  dpr: number
}

export class FlatLines {
  private view = { value: new Vector3() }
  private size = { value: new Vector2() }
  private line = new LineSegments(new BufferGeometry(), this.ink())
  private lit = new LineSegments(new BufferGeometry(), this.ink())
  private face = new Mesh(new BufferGeometry(), this.ink())
  private dots = new Points(new BufferGeometry(), this.ink())
  private litDots = new Points(new BufferGeometry(), this.ink())
  private all = [this.line, this.lit, this.face, this.dots, this.litDots]
  private stage = new Scene()
  private cam = new OrthographicCamera()
  private counts: Uint32Array | null = null
  private uv: Float32Array | null = null
  private at = new BufferAttribute(new Float32Array(0), 2)
  private sel: EditSelection | null = null
  private how = ''
  private span = 1

  constructor() {
    for (const o of this.all) {
      o.frustumCulled = false
      this.stage.add(o)
    }
  }

  private ink(): ShaderMaterial {
    return new ShaderMaterial({
      vertexShader: VERTEX, fragmentShader: FLAT, transparent: true, premultipliedAlpha: true, depthTest: false, depthWrite: false, side: DoubleSide, toneMapped: false,
      uniforms: { uView: this.view, uSize: this.size, uShift: { value: new Vector2() }, uInk: { value: [0, 0, 0, 1] }, uDot: { value: 1 } }
    })
  }

  private list(o: { geometry: BufferGeometry }, list: Uint32Array): void {
    o.geometry.dispose()
    o.geometry = new BufferGeometry()
    o.geometry.setAttribute('position', this.at)
    o.geometry.setIndex(new BufferAttribute(list, 1))
    // Two numbers a point: three can't measure those, and needn't.
    o.geometry.boundingSphere = new Sphere()
  }

  /** `on`: whether a corner is picked, for points and edges. */
  private build(m: PolyMesh, sel: EditSelection, faces: boolean, on: ((corner: number) => boolean) | null, how: string): void {
    const uv = m.uv!, starts = faceStarts(m), fresh = m.counts !== this.counts || uv.length !== this.uv?.length
    if (fresh) {
      this.at = new BufferAttribute(uv, 2)
      const list = new Uint32Array(m.verts.length * 2)
      let long = 0
      for (let f = 0; f < m.counts.length; f++) for (let i = starts[f]; i < starts[f + 1]; i++) {
        const b = i + 1 < starts[f + 1] ? i + 1 : starts[f]
        list[i * 2] = i
        list[i * 2 + 1] = b
        long += Math.hypot(uv[i * 2] - uv[b * 2], uv[i * 2 + 1] - uv[b * 2 + 1])
      }
      this.span = long / Math.max(1, m.verts.length)
      this.list(this.line, list)
      this.list(this.dots, Uint32Array.from({ length: m.verts.length }, (_, i) => i))
    } else if (uv !== this.uv) {
      this.at.array = uv
      this.at.needsUpdate = true
    }
    if (fresh || sel !== this.sel || how !== this.how) {
      const lit: number[] = [], tris: number[] = [], dots: number[] = []
      if (sel.verts.size || sel.faces.size) for (let f = 0; f < m.counts.length; f++) {
        const a = starts[f], z = starts[f + 1], whole = sel.faces.has(f)
        let shown = whole
        for (let i = a; i < z; i++) {
          const b = i + 1 < z ? i + 1 : a
          if (faces ? whole : on!(i) && on!(b)) lit.push(i, b)
          if (!faces && on!(i)) dots.push(i)
          else if (!faces) shown = false
        }
        if (shown) for (let i = a + 1; i + 1 < z; i++) tris.push(a, i, i + 1)
      }
      this.list(this.lit, Uint32Array.from(lit))
      this.list(this.face, Uint32Array.from(tris))
      this.list(this.litDots, Uint32Array.from(dots))
    }
    this.counts = m.counts
    this.uv = uv
    this.sel = sel
    this.how = how
  }

  /** Into the renderer's canvas, on nothing; the caller copies it. `show`: the picked parts as well, and the points. */
  draw(r: WebGLRenderer, m: PolyMesh, v: FlatLook, sel: EditSelection, show: { picked: boolean; points: boolean; faces: boolean; on: (corner: number) => boolean; how: string }): void {
    this.build(m, sel, show.faces, show.on, show.how)
    const { dpr } = v, pw = Math.round(v.width * dpr), ph = Math.round(v.height * dpr), now = r.getSize(new Vector2())
    const auto = r.autoClear, clear = r.getClearColor(new Color()), alpha = r.getClearAlpha()
    if (now.x !== pw || now.y !== ph) r.setSize(pw, ph, false)
    this.view.value.set(v.x * dpr, v.y * dpr, v.k * dpr)
    this.size.value.set(pw, ph)
    const one = (o: (typeof this.all)[number], ink: number[], x = 0, y = 0, dot = 1): void => {
      for (const q of this.all) q.visible = q === o
      const u = (o.material as ShaderMaterial).uniforms
      u.uInk.value = ink
      u.uShift.value.set(x, y)
      u.uDot.value = dot * dpr
      r.render(this.stage, this.cam)
    }
    try {
      r.setRenderTarget(null)
      r.setViewport(0, 0, pw, ph)
      r.setClearColor(0x000000, 0)
      r.clear(true, true, true)
      r.autoClear = false
      // Lines that crowd together let the picture through.
      const thin = Math.max(0.16, Math.min(1, (this.span * v.k) / 9))
      if (show.picked) one(this.face, [1, 0.62, 0.18, 0.3])
      if (thin > 0.5) {
        one(this.line, [0, 0, 0, 0.5 * thin], 1, 0)
        one(this.line, [0, 0, 0, 0.5 * thin], 0, 1)
        one(this.line, [0, 0, 0, 0.5 * thin], -1, -1)
      }
      one(this.line, [0.92, 0.92, 0.92, 0.9 * thin])
      if (show.picked) for (const [x, y] of [[0, 0], [1, 0], [0, 1]]) one(this.lit, [1, 0.65, 0.24, 1], x, y)
      if (show.points && this.span * v.k > 8) one(this.dots, [0.05, 0.05, 0.05, 1], 0, 0, 5)
      if (show.points && show.picked) one(this.litDots, [1, 0.69, 0.3, 1], 0, 0, 7)
    } finally {
      r.autoClear = auto
      r.setClearColor(clear, alpha)
    }
  }

  dispose(): void {
    for (const o of this.all) {
      o.geometry.dispose()
      ;(o.material as ShaderMaterial).dispose()
    }
  }
}
