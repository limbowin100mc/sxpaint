// Bakes a node graph into pictures on the processor, away from the UI thread:
// for graphs too heavy to draw live, and graphics drivers that refuse a
// shader. The window also imports runGraph, for small pictures and for renders
// that can't wait.

import { GraphEval, param, type EvalContext, type NodeGraph } from './nodes'
import { heightToNormals, surfaceNoise } from './procedural'

/** What nodes that read the object need, as plain arrays (rows top to bottom). */
export interface GraphFields {
  place?: { position: Float32Array; extent: number; lo: [number, number, number]; hi: [number, number, number] }
  edges?: Float32Array
  cavities?: Float32Array
  occlusion?: Float32Array
  paint?: Float32Array
  pictures: Record<string, Float32Array>
}

export interface GraphJob {
  graph: NodeGraph
  size: number
  /** Where the graph leaves these empty. */
  roughness: number
  metalness: number
  fields?: GraphFields
  /** See MaterialSpec.coarse. */
  coarse?: { data: Float32Array; width: number; amount: number }
}

type Pixels = Uint8ClampedArray<ArrayBuffer>

/** RGBA pictures, first row at the top (v = 1). */
export interface GraphPixels {
  color?: Pixels
  /** Red clear coat, green roughness, blue metalness. */
  rm?: Pixels
  normal?: Pixels
  emission?: Pixels
  opacity?: Pixels
}

/** Takes the relief a raised shape already has off heights (rows top to bottom; the coarse heights start at v = 0). */
export function takeCoarse(h: Float32Array, S: number, c: NonNullable<GraphJob['coarse']>): void {
  const W = c.width, H = c.data.length / W
  for (let y = 0; y < S; y++) {
    const v = Math.max(0, Math.min(H - 1, (1 - (y + 0.5) / S) * H - 0.5)), y0 = Math.floor(v), y1 = Math.min(H - 1, y0 + 1), fy = v - y0
    for (let x = 0; x < S; x++) {
      const u = Math.max(0, Math.min(W - 1, ((x + 0.5) / S) * W - 0.5)), x0 = Math.floor(u), x1 = Math.min(W - 1, x0 + 1), fx = u - x0
      const a = c.data[y0 * W + x0] * (1 - fx) + c.data[y0 * W + x1] * fx, b = c.data[y1 * W + x0] * (1 - fx) + c.data[y1 * W + x1] * fx
      h[y * S + x] -= c.amount * (a * (1 - fy) + b * fy)
    }
  }
}

/** What a graph reads those fields through, for a square `S` texels wide. */
export function contextOf(f: GraphFields | undefined, S: number): EvalContext {
  if (!f) return {}
  const place = f.place
  return {
    picture: (id) => f.pictures[id] ?? null,
    ...(f.paint ? { paint: () => f.paint! } : {}),
    mesh: place && {
      edges: () => f.edges ?? new Float32Array(S * S),
      cavities: () => f.cavities ?? new Float32Array(S * S),
      occlusion: () => f.occlusion ?? new Float32Array(S * S).fill(1),
      noise: (scale, seed) => surfaceNoise(place.position, place.extent, scale, seed),
      position: (axis) => {
        const c = axis === 'x' ? 0 : axis === 'y' ? 1 : 2, lo = place.lo[c], span = place.hi[c] - lo
        return new Float32Array(S * S).map((_, i) => (span > 0 ? Math.max(0, Math.min(1, (place.position[i * 3 + c] - lo) / span)) : 0.5))
      }
    }
  }
}

/** `ctx` instead of the job's fields, when there is one at hand. */
export function runGraph(job: GraphJob, ctx: EvalContext = contextOf(job.fields, job.size)): GraphPixels {
  const S = job.size, n = S * S
  const b = new GraphEval(job.graph, S, undefined, ctx).bake()
  const out: GraphPixels = {}
  const paint = (fill: (d: Pixels, i: number, j: number) => void): Pixels => {
    const d = new Uint8ClampedArray(n * 4)
    for (let i = 0; i < n; i++) {
      fill(d, i, i * 4)
      d[i * 4 + 3] = 255
    }
    return d
  }
  const rgb = (v: Float32Array): Pixels => paint((d, i, j) => {
    d[j] = Math.round(v[i * 3] * 255)
    d[j + 1] = Math.round(v[i * 3 + 1] * 255)
    d[j + 2] = Math.round(v[i * 3 + 2] * 255)
  })
  if (b.color) out.color = rgb(b.color)
  if (b.emission) out.emission = rgb(b.emission)
  if (b.roughness || b.metalness || b.clearcoat) {
    const { roughness, metalness, clearcoat } = b
    out.rm = paint((d, i, j) => {
      d[j] = clearcoat ? Math.round(clearcoat[i] * 255) : 0
      d[j + 1] = Math.round((roughness ? roughness[i] : job.roughness) * 255)
      d[j + 2] = Math.round((metalness ? metalness[i] : job.metalness) * 255)
    })
  }
  if (b.opacity) {
    const v = b.opacity
    out.opacity = paint((d, i, j) => (d[j] = d[j + 1] = d[j + 2] = Math.round(v[i] * 255)))
  }
  if (b.bump || b.height) {
    const h = b.bump ?? new Float32Array(n).fill(0.5)
    if (b.height) for (let i = 0; i < n; i++) h[i] += b.height[i]
    if (job.coarse) takeCoarse(h, S, job.coarse)
    out.normal = heightToNormals(h, S, 1) as Pixels
  }
  return out
}

/** Works out what fieldsFor will ask for, a little at a time. */
export function* fieldSteps(graph: NodeGraph, ctx: EvalContext): Generator<void> {
  const mesh = ctx.mesh
  if (!mesh?.steps) return
  const types = new Set([graph.nodes, ...(graph.groups ?? []).map((g) => g.nodes)].flat().map((n) => n.type))
  let any = types.has('position') || types.has('surface_noise')
  for (const what of ['edges', 'cavities', 'occlusion'] as const) {
    if (!types.has(what)) continue
    any = true
    yield* mesh.steps(what)
  }
  if (any) yield* mesh.steps('place')
}

/** The parts of an object a graph reads, worked out on the UI thread (they come from the graphics card). */
export function fieldsFor(graph: NodeGraph, size: number, ctx: EvalContext): GraphFields {
  const out: GraphFields = { pictures: {}, ...(ctx.paint ? { paint: ctx.paint() } : {}) }
  for (const nodes of [graph.nodes, ...(graph.groups ?? []).map((g) => g.nodes)]) {
    for (const n of nodes) {
      if (n.type === 'image') {
        const id = param<string>(n, 'picture'), v = id ? ctx.picture?.(id, size) : null
        if (v) out.pictures[id] = v
      }
      if (!ctx.mesh) continue
      if (n.type === 'edges' || n.type === 'cavities' || n.type === 'occlusion') out[n.type] ??= ctx.mesh[n.type]()
      if (n.type === 'edges' || n.type === 'cavities' || n.type === 'occlusion' || n.type === 'position' || n.type === 'surface_noise') out.place ??= ctx.mesh.place?.()
    }
  }
  return out
}

const port = globalThis as unknown as { document?: unknown; onmessage: ((e: MessageEvent<GraphJob & { id: number }>) => void) | null; postMessage?: (m: unknown, transfer: Transferable[]) => void }

// Imported by the window too: only a worker listens.
if (typeof port.document === 'undefined' && typeof port.postMessage === 'function') {
  port.onmessage = ({ data }) => {
    try {
      const pixels = runGraph(data)
      port.postMessage!({ id: data.id, pixels }, Object.values(pixels).map((p) => (p as Pixels).buffer))
    } catch (err) {
      port.postMessage!({ id: data.id, error: err instanceof Error ? err.message : String(err) }, [])
    }
  }
}
