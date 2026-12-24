// A graph's result as the graphics card takes it: triangles with normals, one
// piece for each material, and for copies a list of where they stand. A piece
// is made once for a mesh and keeps its number, so moving a slider that only
// moves copies sends nothing but their places.

import { Matrix4 } from 'three'
import { castData, compAttrs, edgesOf, faceNormalsOf, facesAt, joinMeshes, realize, startsOf, tidy, trianglesOf, vertexNormalsOf, adapt, type GeoCurves, type GeoMesh, type GeoPoints, type GeoSet } from './data'
import { lineOf, roundProfile, sweep } from './curve'
import { icoSphere, withFlatUv } from './mesh'

export interface DrawArrays {
  position: Float32Array
  normal: Float32Array
  uv: Float32Array
  /** Linear light, a colour to multiply the material's by. */
  color?: Float32Array
  index: Uint32Array
  /** The mesh has open edges, so its inside shows: drawn from both sides. */
  open?: boolean
}
export interface Piece { id: number; look: number; arrays: DrawArrays }
export interface DrawPart {
  piece: Piece
  /** Column-major 4x4 per copy; without it the piece stands once, where it is. */
  copies?: Float32Array
  /** A colour for each copy, linear light. */
  tints?: Float32Array
}

const linear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
let nextPiece = 1
const made = new WeakMap<GeoMesh, Piece[]>()
const mirrored = new WeakMap<Piece, Piece>()

/** Triangles with normals: a piece for each material the mesh has. */
export function piecesOf(m: GeoMesh): Piece[] {
  let out = made.get(m)
  if (!out) made.set(m, (out = cut(m)))
  return out
}

function cut(src: GeoMesh): Piece[] {
  if (!src.counts.length) return []
  const m = src.attrs.has('uv') ? src : withFlatUv(src), nf = m.counts.length, nc = m.verts.length, nv = m.pos.length / 3
  const starts = startsOf(m), fn = faceNormalsOf(m), { corners, face } = trianglesOf(m)
  const angles = m.attrs.get('smooth')?.data, nor = new Float32Array(nc * 3)
  let round = !!angles
  if (angles) for (let f = 0; f < nf && round; f++) round = angles[f] >= 179.9
  if (round) {
    const vn = vertexNormalsOf(m)
    for (let c = 0; c < nc; c++) for (let k = 0; k < 3; k++) nor[c * 3 + k] = vn[m.verts[c] * 3 + k]
  } else {
    const vf = facesAt(m), size = new Float32Array(nf), cos = new Float32Array(nf)
    for (let f = 0; f < nf; f++) {
      size[f] = Math.hypot(fn[f * 3], fn[f * 3 + 1], fn[f * 3 + 2]) || 1
      cos[f] = Math.cos((Math.max(0, Math.min(180, angles ? angles[f] : 30)) * Math.PI) / 180) - 1e-6
    }
    for (let f = 0; f < nf; f++) for (let c = starts[f]; c < starts[f] + m.counts[f]; c++) {
      const v = m.verts[c]
      let x = 0, y = 0, z = 0
      for (let k = vf.start[v]; k < vf.start[v + 1]; k++) {
        const o = vf.list[k]
        // An edge is soft only when both its faces say so.
        if (o !== f && (fn[f * 3] * fn[o * 3] + fn[f * 3 + 1] * fn[o * 3 + 1] + fn[f * 3 + 2] * fn[o * 3 + 2]) / (size[f] * size[o]) < Math.max(cos[f], cos[o])) continue
        x += fn[o * 3]
        y += fn[o * 3 + 1]
        z += fn[o * 3 + 2]
      }
      const l = Math.hypot(x, y, z) || 1
      nor[c * 3] = x / l
      nor[c * 3 + 1] = y / l
      nor[c * 3 + 2] = z / l
    }
  }
  const uv = m.attrs.get('uv')!.data, tint = m.attrs.get('color'), looks = m.attrs.get('material')?.data
  let col: Float32Array | null = null
  if (tint) col = adapt({ mesh: m }, 'mesh', castData(tint.data, tint.kind, 'color'), 3, tint.domain, 'corner', false).map(linear)
  const by = new Map<number, number[]>()
  for (let t = 0; t < face.length; t++) {
    const l = looks ? Math.round(looks[face[t]]) : 0, list = by.get(l)
    if (list) list.push(t)
    else by.set(l, [t])
  }
  const out: Piece[] = [], open = edgesOf(m).f1.some((f) => f < 0)
  for (const [look, tris] of [...by].sort((a, b) => a[0] - b[0])) {
    // Corners at one point that agree in everything share a drawn point.
    const head = new Int32Array(nv).fill(-1), next: number[] = [], from: number[] = [], index = new Uint32Array(tris.length * 3)
    const same = (a: number, b: number): boolean => {
      for (let k = 0; k < 3; k++) if (Math.abs(nor[a * 3 + k] - nor[b * 3 + k]) > 1e-3 || (col && Math.abs(col[a * 3 + k] - col[b * 3 + k]) > 1e-3)) return false
      return Math.abs(uv[a * 3] - uv[b * 3]) < 1e-5 && Math.abs(uv[a * 3 + 1] - uv[b * 3 + 1]) < 1e-5
    }
    tris.forEach((t, i) => {
      for (let j = 0; j < 3; j++) {
        const c = corners[t * 3 + j], v = m.verts[c]
        let p = head[v]
        while (p >= 0 && from[p] !== c && !same(from[p], c)) p = next[p]
        if (p < 0) {
          p = from.length
          from.push(c)
          next.push(head[v])
          head[v] = p
        }
        index[i * 3 + j] = p
      }
    })
    const n = from.length, a: DrawArrays = { position: new Float32Array(n * 3), normal: new Float32Array(n * 3), uv: new Float32Array(n * 2), index, ...(col ? { color: new Float32Array(n * 3) } : {}), ...(open ? { open } : {}) }
    from.forEach((c, i) => {
      const v = m.verts[c]
      for (let k = 0; k < 3; k++) {
        a.position[i * 3 + k] = m.pos[v * 3 + k]
        a.normal[i * 3 + k] = nor[c * 3 + k]
        if (col) a.color![i * 3 + k] = col[c * 3 + k]
      }
      a.uv[i * 2] = uv[c * 3]
      a.uv[i * 2 + 1] = uv[c * 3 + 1]
    })
    out.push({ id: nextPiece++, look, arrays: a })
  }
  return out
}

/** A piece for copies turned inside out by a mirror: its triangles run the other way. */
function turned(p: Piece): Piece {
  let o = mirrored.get(p)
  if (!o) {
    const index = p.arrays.index.slice()
    for (let i = 0; i < index.length; i += 3) [index[i + 1], index[i + 2]] = [index[i + 2], index[i + 1]]
    mirrored.set(p, (o = { id: nextPiece++, look: p.look, arrays: { ...p.arrays, index } }))
  }
  return o
}

const tubes = new WeakMap<GeoCurves, GeoMesh | undefined>()
/** Curves left at the end show as thin round tubes, as thick as their `radius` says. */
function tubeOf(c: GeoCurves): GeoMesh | undefined {
  if (!tubes.has(c)) {
    tubes.set(c, sweep(lineOf(c), roundProfile(1, 8), true, () => 1).mesh)
  }
  return tubes.get(c)
}

const ball = icoSphere(1, 2)
/** Loose points show as small balls. */
function ballsOf(p: GeoPoints): Float32Array {
  const n = p.pos.length / 3, r = p.attrs.get('radius')?.data, out = new Float32Array(n * 16)
  for (let i = 0; i < n; i++) {
    const k = Math.max(0, r ? r[i] : 1) * 2, a = i * 16
    out[a] = out[a + 5] = out[a + 10] = k
    out[a + 12] = p.pos[i * 3]
    out[a + 13] = p.pos[i * 3 + 1]
    out[a + 14] = p.pos[i * 3 + 2]
    out[a + 15] = 1
  }
  return out
}

interface Spread { n: number; mats: Float32Array; tints: Float32Array | null }

/** Everything there is to draw. */
export function drawParts(set: GeoSet): DrawPart[] {
  const out: DrawPart[] = [], lists = new Map<number, { piece: Piece; l: Spread[] }>()
  const put = (piece: Piece, s: Spread): void => {
    const had = lists.get(piece.id)
    if (had) had.l.push(s)
    else lists.set(piece.id, { piece, l: [s] })
  }
  const add = (piece: Piece, s: Spread): void => {
    // Mirrored copies go in a list of their own.
    const flips: number[] = [], e = s.mats
    for (let i = 0; i < s.n; i++) {
      const a = i * 16
      if (e[a] * (e[a + 5] * e[a + 10] - e[a + 6] * e[a + 9]) - e[a + 4] * (e[a + 1] * e[a + 10] - e[a + 2] * e[a + 9]) + e[a + 8] * (e[a + 1] * e[a + 6] - e[a + 2] * e[a + 5]) < 0) flips.push(i)
    }
    if (!flips.length) return put(piece, s)
    const bad = new Set(flips), take = (keep: (i: number) => boolean): Spread => {
      const at: number[] = []
      for (let i = 0; i < s.n; i++) if (keep(i)) at.push(i)
      const mats = new Float32Array(at.length * 16), tints = s.tints && new Float32Array(at.length * 3)
      at.forEach((i, k) => { mats.set(e.subarray(i * 16, i * 16 + 16), k * 16); tints?.set(s.tints!.subarray(i * 3, i * 3 + 3), k * 3) })
      return { n: at.length, mats, tints }
    }
    if (flips.length < s.n) put(piece, take((i) => !bad.has(i)))
    put(turned(piece), take((i) => bad.has(i)))
  }
  const walk = (s: GeoSet, at: Spread | null, depth: number): void => {
    let m = s.mesh
    if (s.curves) { const t = tubeOf(s.curves); m = m && t ? (at ? undefined : joinMeshes([m, t])) : m ?? t; if (s.mesh && t && at) for (const x of [s.mesh, t]) for (const p of piecesOf(x)) add(p, at) }
    if (m) for (const p of piecesOf(m)) { if (at) add(p, at); else out.push({ piece: p }) }
    if (s.points && s.points.pos.length) {
      const own = ballsOf(s.points), n = own.length / 16, c = s.points.attrs.get('color')
      add(piecesOf(ball)[0], times(at, { n, mats: own, tints: c ? castData(c.data, c.kind, 'color').map(linear) : null }))
    }
    if (!s.instances || depth > 32) return
    const it = s.instances, c = compAttrs(s, 'instances')?.get('color'), tint = c && castData(c.data, c.kind, 'color')
    const per: number[][] = it.refs.map(() => [])
    for (let i = 0; i < it.ref.length; i++) per[it.ref[i]].push(i)
    per.forEach((list, r) => {
      if (!list.length) return
      const mats = new Float32Array(list.length * 16), tints = tint ? new Float32Array(list.length * 3) : null
      list.forEach((i, k) => {
        mats.set(it.mat.subarray(i * 16, i * 16 + 16), k * 16)
        if (tints) for (let x = 0; x < 3; x++) tints[k * 3 + x] = linear(tint![i * 3 + x])
      })
      walk(it.refs[r], times(at, { n: list.length, mats, tints }), depth + 1)
    })
  }
  walk(tidy(set), null, 0)
  for (const { piece, l } of lists.values()) {
    const n = l.reduce((a, s) => a + s.n, 0), some = l.some((s) => s.tints), copies = l.length === 1 ? l[0].mats : new Float32Array(n * 16)
    const tints = !some ? undefined : l.length === 1 ? l[0].tints! : new Float32Array(n * 3).fill(1)
    if (l.length > 1) {
      let at = 0
      for (const s of l) {
        copies.set(s.mats, at * 16)
        if (s.tints) tints?.set(s.tints, at * 3)
        at += s.n
      }
    }
    out.push({ piece, copies, ...(tints ? { tints } : {}) })
  }
  return out
}

/** Copies of copies: every one of `b` in every one of `a`. */
function times(a: Spread | null, b: Spread): Spread {
  if (!a) return b
  const n = a.n * b.n
  if (n > 2_000_000) throw new Error(`${n.toLocaleString('en')} copies in all are too many: 2,000,000 at most.`)
  const mats = new Float32Array(n * 16), tints = a.tints || b.tints ? new Float32Array(n * 3).fill(1) : null, A = new Matrix4(), B = new Matrix4()
  for (let i = 0, k = 0; i < a.n; i++) {
    A.fromArray(a.mats, i * 16)
    for (let j = 0; j < b.n; j++, k++) {
      B.fromArray(b.mats, j * 16).premultiply(A).toArray(mats, k * 16)
      if (tints) for (let x = 0; x < 3; x++) tints[k * 3 + x] = (a.tints ? a.tints[i * 3 + x] : 1) * (b.tints ? b.tints[j * 3 + x] : 1)
    }
  }
  return { n, mats, tints }
}

/** An attribute a result has: on what, and its kind. */
export interface AttributeInfo { name: string; on: string; kind: string }

/** A plain mesh of shared points, for the steps after the graph and for other objects. */
export interface Joined { pos: Float32Array; tri: Uint32Array; uv: Float32Array; crease: number; copies: number }

export function joinedOf(set: GeoSet): Joined {
  const s = tidy(set), copies = s.instances?.ref.length ?? 0, r = realize(s), list: GeoMesh[] = []
  if (r.mesh) list.push(r.mesh)
  if (r.curves) { const t = tubeOf(r.curves); if (t) list.push(t) }
  if (r.points?.pos.length) {
    const b = realize({ instances: { refs: [{ mesh: ball }], ref: new Uint32Array(r.points.pos.length / 3), mat: ballsOf(r.points), attrs: new Map() } }).mesh
    if (b) list.push(b)
  }
  const m = joinMeshes(list)
  if (!m || !m.counts.length) return { pos: new Float32Array(0), tri: new Uint32Array(0), uv: new Float32Array(0), crease: 40, copies }
  const full = m.attrs.has('uv') ? m : withFlatUv(m), { corners } = trianglesOf(full), uv = full.attrs.get('uv')!.data, tri = new Uint32Array(corners.length), out = new Float32Array(corners.length * 2), a = full.attrs.get('smooth')?.data
  for (let i = 0; i < corners.length; i++) {
    tri[i] = full.verts[corners[i]]
    out[i * 2] = uv[corners[i] * 3]
    out[i * 2 + 1] = uv[corners[i] * 3 + 1]
  }
  return { pos: full.pos.slice(), tri, uv: out, crease: a?.length ? Math.min(89, a.reduce((x, y) => Math.min(x, y), 180)) : 30, copies }
}
