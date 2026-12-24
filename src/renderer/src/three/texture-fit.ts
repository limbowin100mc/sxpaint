// How large a picture has to be to look sharp in a view, and how to make all
// of a scene's pictures fit in the video memory sxpaint may use.
//
// The top part is plain arithmetic on arrays (it runs in the unit tests);
// textureSizeFor at the bottom takes three.js objects.

import { Matrix4, type BufferGeometry, type PerspectiveCamera } from 'three'
import { limits } from './resources'

/** The smallest and largest picture textureSizeFor asks for, px. */
export const MIN_TEXTURE = 512
export const MAX_TEXTURE = 8192

/** A picture may fall this much short of one texel per pixel before the next power of two is taken: 5% softer is not seen, four times the memory is. */
const SLACK = 1.05

/** Share of the seen surface (by area on screen) that gets its full texel per pixel: a few stretched slivers must not decide. */
const PERCENTILE = 0.95

/** Triangles looked at for one answer. */
const MAX_LOOKED = 6000

/** A surface as the fit sees it. */
export interface FitSurface {
  positions: ArrayLike<number>
  uvs: ArrayLike<number>
  index?: ArrayLike<number> | null
  /** Object to world, column by column (three.js order). */
  world: ArrayLike<number>
  /** How often the picture repeats over the UV square, across and down. Default 1. */
  repeat?: readonly [number, number]
  /** Only this part of the index (or of the corners), as a geometry group. */
  range?: { start: number; count: number }[]
}

export interface FitCamera {
  /** World to clip space, column by column. */
  viewProjection: ArrayLike<number>
  /** The picture made, px. */
  width: number
  height: number
}

const times = (m: ArrayLike<number>, x: number, y: number, z: number): [number, number, number, number] => [
  m[0] * x + m[4] * y + m[8] * z + m[12],
  m[1] * x + m[5] * y + m[9] * z + m[13],
  m[2] * x + m[6] * y + m[10] * z + m[14],
  m[3] * x + m[7] * y + m[11] * z + m[15]
]

type Corner = { x: number; y: number; z: number; u: number; v: number }

/**
 * How many output pixels one picture width covers on the surface, where the
 * surface shows largest: the size at which one texel covers one pixel. 0 when
 * nothing of it is in view.
 */
export function picturePixels(s: FitSurface, view: FitCamera): number {
  const ranges = s.range ?? [{ start: 0, count: s.index ? s.index.length : s.positions.length / 3 }]
  const total = ranges.reduce((n, r) => n + Math.floor(r.count / 3), 0)
  if (!total) return 0
  const stride = Math.max(1, Math.ceil(total / MAX_LOOKED))
  const [ru, rv] = s.repeat ?? [1, 1]
  const { width: W, height: H, viewProjection: M } = view
  const found: { px: number; area: number }[] = []

  const corner = (i: number): Corner => {
    const [x, y, z] = times(s.world, s.positions[i * 3], s.positions[i * 3 + 1], s.positions[i * 3 + 2])
    return { x, y, z, u: s.uvs[i * 2] * ru, v: s.uvs[i * 2 + 1] * rv }
  }
  const look = (a: Corner, b: Corner, c: Corner, depth: number): void => {
    const p = [a, b, c].map((k) => times(M, k.x, k.y, k.z))
    // All of it on the far side of one edge of the frame (or behind the camera): not seen.
    if (p.every((q) => q[3] <= 0) || p.every((q) => q[0] > q[3]) || p.every((q) => q[0] < -q[3]) || p.every((q) => q[1] > q[3]) || p.every((q) => q[1] < -q[3]) || p.every((q) => q[2] < -q[3])) return
    const behind = p.some((q) => q[3] <= 1e-6 || q[2] < -q[3])
    const s2 = p.map((q) => [((q[0] / q[3]) * 0.5 + 0.5) * W, ((q[1] / q[3]) * 0.5 + 0.5) * H])
    const near = Math.min(...p.map((q) => q[3])), far = Math.max(...p.map((q) => q[3]))
    // A big triangle runs from near to far: look at its parts, each as good as flat.
    if (depth < 6 && (behind || far / near > 1.3 || s2.some((q) => q[0] < -W || q[0] > 2 * W || q[1] < -H || q[1] > 2 * H))) {
      const mid = (p1: Corner, p2: Corner): Corner => ({ x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2, z: (p1.z + p2.z) / 2, u: (p1.u + p2.u) / 2, v: (p1.v + p2.v) / 2 })
      const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a)
      look(a, ab, ca, depth + 1)
      look(ab, b, bc, depth + 1)
      look(ca, bc, c, depth + 1)
      look(ab, bc, ca, depth + 1)
      return
    }
    if (behind) return
    const du1 = b.u - a.u, dv1 = b.v - a.v, du2 = c.u - a.u, dv2 = c.v - a.v
    const det = du1 * dv2 - du2 * dv1
    if (Math.abs(det) < 1e-14) return
    const x1 = s2[1][0] - s2[0][0], y1 = s2[1][1] - s2[0][1], x2 = s2[2][0] - s2[0][0], y2 = s2[2][1] - s2[0][1]
    // Pixels per step of u and of v, and from them the direction the picture is stretched most (the larger singular value).
    const xu = (x1 * dv2 - x2 * dv1) / det, yu = (y1 * dv2 - y2 * dv1) / det
    const xv = (x2 * du1 - x1 * du2) / det, yv = (y2 * du1 - y1 * du2) / det
    const e = xu * xu + yu * yu, g = xv * xv + yv * yv, f = xu * xv + yu * yv
    const px = Math.sqrt((e + g + Math.sqrt((e - g) * (e - g) + 4 * f * f)) / 2)
    const area = Math.abs(x1 * y2 - x2 * y1) / 2
    if (Number.isFinite(px) && area > 0) found.push({ px, area })
  }

  let seen = 0
  for (const r of ranges) {
    for (let t = 0; t < Math.floor(r.count / 3); t++) {
      if (seen++ % stride) continue
      const at = (k: number): number => (s.index ? s.index[r.start + t * 3 + k] : r.start + t * 3 + k)
      look(corner(at(0)), corner(at(1)), corner(at(2)), 0)
    }
  }
  if (!found.length) return 0
  found.sort((a, b) => a.px - b.px)
  const all = found.reduce((n, x) => n + x.area, 0)
  let sum = 0
  for (const x of found) {
    sum += x.area
    if (sum >= all * PERCENTILE) return x.px
  }
  return found[found.length - 1].px
}

/** The power of two that gives `px` pixels a texel each, between `min` and `max`. */
export function roundSize(px: number, min = MIN_TEXTURE, max = MAX_TEXTURE): number {
  let s = 1
  while (s * SLACK < px && s < max) s *= 2
  // A limit that isn't a power of two counts as the one below it.
  while (s > max) s /= 2
  return Math.max(min, s)
}

/** A picture that wants a place in the budget. */
export interface PictureWish {
  /** Pixels at which it is as sharp as the view shows (picturePixels). */
  px: number
  /** The size it has now, a power of two. */
  size: number
}

/** Bytes of a stack of square RGBA layers. */
export const layerBytes = (layers: number, size: number): number => layers * size * size * 4

export interface PicturePlace {
  layer: number
  /** The square it fills, in px from the layer's corner. */
  x: number
  y: number
  size: number
}

export interface PicturePlan {
  /** Side of every layer, px. */
  size: number
  layers: number
  places: PicturePlace[]
}

/**
 * Packs squares of power-of-two sizes into layers as large as the largest:
 * largest first, each layer cut in quarters as needed, so nothing is wasted
 * but the last layer's rest.
 */
export function packSquares(sizes: number[]): PicturePlan {
  const S = Math.max(1, ...sizes)
  const places: PicturePlace[] = new Array(sizes.length)
  const free: PicturePlace[] = []
  let layers = 0
  const order = sizes.map((s, i) => ({ s, i })).sort((a, b) => b.s - a.s || a.i - b.i)
  for (const { s, i } of order) {
    // The smallest free square that holds it; the first of those, so the result is always the same.
    let best = -1
    for (let k = 0; k < free.length; k++) if (free[k].size >= s && (best < 0 || free[k].size < free[best].size)) best = k
    let at: PicturePlace
    if (best >= 0) at = free.splice(best, 1)[0]
    else at = { layer: layers++, x: 0, y: 0, size: S }
    while (at.size > s) {
      const h = at.size / 2
      free.push({ layer: at.layer, x: at.x + h, y: at.y, size: h }, { layer: at.layer, x: at.x, y: at.y + h, size: h }, { layer: at.layer, x: at.x + h, y: at.y + h, size: h })
      at = { layer: at.layer, x: at.x, y: at.y, size: h }
    }
    places[i] = at
  }
  return { size: S, layers: Math.max(1, layers), places }
}

/**
 * Sizes that fit in `bytes`: while the pictures are too much, the one that
 * loses least is halved (the one whose texels would still cover the fewest
 * pixels each). `cells` says whether small pictures can share a layer; if not,
 * every layer is as large as the largest picture.
 */
export function fitPictures(wishes: PictureWish[], bytes: number, opts: { min?: number; cells?: boolean } = {}): number[] {
  const min = opts.min ?? MIN_TEXTURE
  const sizes = wishes.map((w) => w.size)
  const cost = (): number => (opts.cells === false ? layerBytes(sizes.length, Math.max(1, ...sizes)) : ((p) => layerBytes(p.layers, p.size))(packSquares(sizes)))
  while (sizes.length && cost() > bytes) {
    let best = -1, blur = Infinity
    for (let i = 0; i < sizes.length; i++) {
      if (sizes[i] / 2 < min) continue
      const b = Math.max(wishes[i].px, 1) / (sizes[i] / 2)
      // Equal losses: the larger one frees more.
      if (b < blur - 1e-9 || (Math.abs(b - blur) <= 1e-9 && sizes[i] > sizes[best])) {
        best = i
        blur = b
      }
    }
    if (best < 0) return sizes
    sizes[best] /= 2
  }
  // One halving can free more than was needed: give back what still fits, the blurriest first.
  const order = sizes.map((_, i) => i).sort((a, b) => wishes[b].px / sizes[b] - wishes[a].px / sizes[a] || a - b)
  for (const i of order) {
    while (sizes[i] < wishes[i].size) {
      sizes[i] *= 2
      if (cost() <= bytes) continue
      sizes[i] /= 2
      break
    }
  }
  return sizes
}

// ── With three.js objects ──────────────────────────────────────────────────

/** What is measured: a mesh, or anything with a geometry and where it stands. */
export interface FitObject {
  geometry: BufferGeometry
  matrixWorld: Matrix4
  /** How often the picture repeats over the UV square. Default 1. */
  repeat?: readonly [number, number]
  /** Only these parts of the geometry (a tile's groups). */
  range?: { start: number; count: number }[]
}

export interface FitView {
  camera: PerspectiveCamera
  /** The picture made, px. */
  width: number
  height: number
}

/** Pixels one picture width covers on the object, where it shows largest (see picturePixels). 0 out of view. */
export function pixelsFor(object: FitObject, view: FitView): number {
  const pos = object.geometry.getAttribute('position'), uv = object.geometry.getAttribute('uv')
  if (!pos || !uv) return 0
  view.camera.updateMatrixWorld()
  const vp = new Matrix4().multiplyMatrices(view.camera.projectionMatrix, view.camera.matrixWorldInverse)
  return picturePixels(
    {
      positions: pos.array, uvs: uv.array, index: object.geometry.index?.array ?? null, world: object.matrixWorld.elements,
      ...(object.repeat ? { repeat: object.repeat } : {}), ...(object.range ? { range: object.range } : {})
    },
    { viewProjection: vp.elements, width: view.width, height: view.height }
  )
}

/** The largest picture allowed now: the graphics card's and the power mode's limits, a power of two. */
export function largestTexture(): number {
  return roundSize(MAX_TEXTURE, 256, Math.min(MAX_TEXTURE, limits().maxTexture))
}

/**
 * The size, in px, a picture over this object needs so that one of its texels
 * covers at most about one pixel of this view: a power of two from 512 to
 * 8192, and no more than the power mode allows. `pictures` is how many
 * pictures of that size the object takes: they may use up to half of the
 * video memory allowed, since other objects need some too.
 */
export function textureSizeFor(object: FitObject, view: FitView, pictures = 1): number {
  let s = roundSize(pixelsFor(object, view), MIN_TEXTURE, largestTexture())
  // Mipmaps add a third.
  while (s > MIN_TEXTURE && (layerBytes(pictures, s) * 4) / 3 > limits().videoMB * 1048576 * 0.5) s /= 2
  return s
}

/** How the last render's pictures were cut to fit the video memory: how many were, and the largest size wanted and given, px. */
export interface FitReport {
  pictures: number
  asked: number
  used: number
}

/** The last fit that had to give something up, or null when every picture got what it needs. */
export let lastFit: FitReport | null = null

/** Notes what was wanted and given, picture by picture. */
export function noteFit(asked: number[], used: number[]): void {
  const pictures = asked.filter((s, i) => used[i] < s).length
  lastFit = pictures ? { pictures, asked: Math.max(...asked), used: Math.max(...used) } : null
}
