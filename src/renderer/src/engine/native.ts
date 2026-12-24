// The renderer's side of the native core (src/main/native.ts runs it as its
// own process). Everything here fails soft: without the core, callers keep
// their own JavaScript or GPU path.

import type { NativeAnswer, NativeStatus } from '../../../shared/ipc'

let status: Promise<NativeStatus | null> | null = null

/** What the core is and can do; asked once, then again after a crash or `refresh`. */
export function nativeStatus(refresh = false): Promise<NativeStatus | null> {
  if (!status || refresh) {
    const api = window.sxpaint
    status = api?.nativeStatus ? api.nativeStatus().catch(() => null) : Promise.resolve(null)
  }
  return status
}

/**
 * For this session: `denoise: false` keeps the GPU denoise, `engine:
 * 'built-in'` skips Open Image Denoise, `embree: false` keeps the GPU and
 * JavaScript ray work, `tracer: false` keeps path tracing in WebGL (tests
 * compare them).
 */
export const nativeOptions: { denoise: boolean; engine: 'auto' | 'built-in'; guides: boolean; embree: boolean; tracer: boolean } = { denoise: true, engine: 'auto', guides: true, embree: true, tracer: true }

export interface DenoiseRequest {
  width: number
  height: number
  /** RGBA, rows from the bottom as WebGL reads them; halves as Uint16Array or floats as Float32Array. */
  color: Uint16Array | Float32Array
  /** Optional guides, same size and format: surface colour, and normals packed into 0..1 (MeshNormalMaterial). */
  albedo?: Uint16Array | Float32Array
  normal?: Uint16Array | Float32Array
  hdr?: boolean
  engine?: 'auto' | 'built-in'
}

export interface DenoiseResult {
  /** RGBA floats, same rows as the input. */
  pixels: Float32Array
  engine: string
  ms: number
}

/** Denoises in the native core: Open Image Denoise when it is installed, else the core's own filter. */
export async function nativeDenoise(req: DenoiseRequest): Promise<DenoiseResult> {
  const api = window.sxpaint
  if (!api?.nativeCall) throw new Error("The native core isn't available here.")
  const half = req.color instanceof Uint16Array
  const parts = [req.color, ...(req.albedo && req.normal && nativeOptions.guides ? [req.albedo, req.normal] : [])]
  const bytes = parts.reduce((n, p) => n + p.byteLength, 0)
  const payload = new Uint8Array(bytes)
  let off = 0
  for (const p of parts) {
    payload.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), off)
    off += p.byteLength
  }
  try {
    const { header, payload: out } = await api.nativeCall(
      {
        op: 'denoise', width: req.width, height: req.height, format: half ? 'half' : 'float',
        aux: parts.length === 3, normal_packed: true, hdr: req.hdr !== false, engine: req.engine ?? nativeOptions.engine
      },
      payload
    )
    // Copied into its own buffer: the IPC one may not be aligned for floats.
    const pixels = new Float32Array(out.byteLength / 4)
    new Uint8Array(pixels.buffer).set(out)
    return { pixels, engine: String(header['engine']), ms: Number(header['ms']) }
  } catch (err) {
    // A crash restarts the core on the next call; ask again what it is then.
    status = null
    throw new Error(cleanIpcError(err))
  }
}

/** Electron wraps errors from the main process in "Error invoking remote method …: Error: "; the message is what follows. */
export function cleanIpcError(err: unknown): string {
  return String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

// ── Ray work (Embree in the core) ──────────────────────────────────────────

/** Whether the core has Embree for ray work. */
export async function nativeHasEmbree(): Promise<boolean> {
  if (!nativeOptions.embree) return false
  const s = await nativeStatus()
  return !!s?.info?.['embree']
}

/** Meshes the core holds, by a caller's key (geometry and size), so the same model isn't sent twice. */
const meshHandles = new Map<string, number>()

function bytesOf(...parts: ArrayBufferView[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let off = 0
  for (const p of parts) {
    out.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), off)
    off += p.byteLength
  }
  return out
}

async function call(header: Record<string, unknown>, payload?: Uint8Array) {
  const api = window.sxpaint
  if (!api?.nativeCall) throw new Error("The native core isn't available here.")
  try {
    return await api.nativeCall(header, payload)
  } catch (err) {
    status = null
    throw new Error(cleanIpcError(err))
  }
}

/** A triangle mesh in the core: positions (xyz) and indices (three a triangle). Reuses the one under `key`. */
export async function nativeMesh(key: string, positions: Float32Array, indices: Uint32Array): Promise<number> {
  const had = meshHandles.get(key)
  if (had !== undefined) return had
  const { header } = await call({ op: 'mesh_build', vertices: positions.length / 3, triangles: indices.length / 3 }, bytesOf(positions, indices))
  const handle = Number(header['mesh'])
  meshHandles.set(key, handle)
  // The core keeps 16; forget the oldest handles past that.
  while (meshHandles.size > 16) meshHandles.delete(meshHandles.keys().next().value!)
  return handle
}

/** Runs `fn` on the mesh, building it again once if the core lost it (restarted, or dropped it as old). */
async function withMesh<T>(key: string, build: () => { positions: Float32Array; indices: Uint32Array }, fn: (mesh: number) => Promise<T>): Promise<T> {
  let m = meshHandles.get(key)
  if (m === undefined) {
    const g = build()
    m = await nativeMesh(key, g.positions, g.indices)
  }
  try {
    return await fn(m)
  } catch (err) {
    if (!/^No mesh /.test((err as Error).message)) throw err
    meshHandles.delete(key)
    const g = build()
    return fn(await nativeMesh(key, g.positions, g.indices))
  }
}

export interface OcclusionOptions {
  rays?: number
  /** How far an occluder still counts (default: any distance). */
  distance?: number
  /** How far off the surface rays start. */
  bias?: number
}

/** One float per point from a point op ("occlusion" or "thickness") on the mesh. */
async function pointOp(
  op: string, key: string, build: () => { positions: Float32Array; indices: Uint32Array }, points: Float32Array, normals: Float32Array, opts: OcclusionOptions
): Promise<{ values: Float32Array; ms: number }> {
  return withMesh(key, build, async (mesh) => {
    const { header, payload } = await call(
      { op, mesh, count: points.length / 3, ...(opts.rays ? { rays: opts.rays } : {}), ...(opts.distance ? { distance: opts.distance } : {}), ...(opts.bias !== undefined ? { bias: opts.bias } : {}) },
      bytesOf(points, normals)
    )
    const values = new Float32Array(payload.byteLength / 4)
    new Uint8Array(values.buffer).set(payload)
    return { values, ms: Number(header['ms']) }
  })
}

/** Ray-traced ambient occlusion at points with normals (xyz each): 1 open, 0 hidden. */
export function nativeOcclusion(
  key: string, build: () => { positions: Float32Array; indices: Uint32Array }, points: Float32Array, normals: Float32Array, opts: OcclusionOptions = {}
): Promise<{ values: Float32Array; ms: number }> {
  return pointOp('occlusion', key, build, points, normals, { rays: 64, ...opts })
}

/** Wall thickness at points with outward normals: the mean distance through the solid (`distance` where it finds no far side). */
export function nativeThickness(
  key: string, build: () => { positions: Float32Array; indices: Uint32Array }, points: Float32Array, normals: Float32Array, opts: OcclusionOptions = {}
): Promise<{ values: Float32Array; ms: number }> {
  return pointOp('thickness', key, build, points, normals, { rays: 16, ...opts })
}

/** Casts rays (origin xyz, direction xyz, six floats each): distance (-1 miss), triangle and unit normal per ray. */
export async function nativeRaycast(
  key: string, build: () => { positions: Float32Array; indices: Uint32Array }, rays: Float32Array, opts: { near?: number; far?: number } = {}
): Promise<{ t: Float32Array; triangle: Int32Array; normal: Float32Array; ms: number }> {
  return withMesh(key, build, async (mesh) => {
    const n = rays.length / 6
    const { header, payload } = await call({ op: 'raycast', mesh, count: n, ...(opts.near ? { near: opts.near } : {}), ...(opts.far ? { far: opts.far } : {}) }, bytesOf(rays))
    const buf = new ArrayBuffer(payload.byteLength)
    new Uint8Array(buf).set(payload)
    return { t: new Float32Array(buf, 0, n), triangle: new Int32Array(buf, n * 4, n), normal: new Float32Array(buf, n * 8, n * 3), ms: Number(header['ms']) }
  })
}

/** True when the core was built with Jolt Physics (cloth and soft bodies). */
export async function nativeHasJolt(): Promise<boolean> {
  return !!(await nativeStatus())?.info?.['jolt']
}

export interface SoftBodyInput {
  /** Metres, xyz per point. */
  positions: Float32Array
  indices: Uint32Array
  /** 1 holds a point where it is. */
  pins: Float32Array
  colliders: { positions: Float32Array; indices: Uint32Array }[]
  frames: number
  fps: number
  substeps?: number
  iterations?: number
  /** Compliance (inverse stiffness), m/N; bend < 0 turns bending off. */
  stretch?: number
  shear?: number
  bend?: number
  pressure?: number
  damping?: number
  friction?: number
  /** kg/m². */
  density?: number
  radius?: number
  /** m/s², m/s. */
  gravity?: [number, number, number]
  wind?: [number, number, number]
  gust?: number
  seed?: number
}

/** Runs a cloth or soft body in the core (Jolt). Answers every point's position on every frame, metres. */
export async function nativeSoftBody(req: SoftBodyInput): Promise<{ positions: Float32Array; ms: number; constraints: number }> {
  const g = req.gravity ?? [0, -9.81, 0], w = req.wind ?? [0, 0, 0]
  const { header, payload } = await call(
    {
      op: 'softbody', vertices: req.positions.length / 3, triangles: req.indices.length / 3,
      colliders: req.colliders.map((c) => `${c.positions.length / 3},${c.indices.length / 3}`).join(';'),
      frames: req.frames, fps: req.fps, substeps: req.substeps ?? 4, iterations: req.iterations ?? 8,
      stretch: req.stretch ?? 0, shear: req.shear ?? 0, bend: req.bend ?? 0.01, pressure: req.pressure ?? 0,
      damping: req.damping ?? 0.1, friction: req.friction ?? 0.4, density: req.density ?? 0.3, radius: req.radius ?? 0.005,
      gx: g[0], gy: g[1], gz: g[2], wx: w[0], wy: w[1], wz: w[2], gust: req.gust ?? 0.4, seed: req.seed ?? 1
    },
    bytesOf(req.positions, req.indices, req.pins, ...req.colliders.flatMap((c) => [c.positions, c.indices]))
  )
  if (!header['ok']) throw new Error(String(header['error'] ?? 'The soft body simulation failed.'))
  // Copied into its own buffer: the IPC one may not be aligned for floats.
  const positions = new Float32Array(payload.byteLength / 4)
  new Uint8Array(positions.buffer).set(payload)
  return { positions, ms: Number(header['ms']), constraints: Number(header['constraints']) }
}

// ── Path tracing (native/src/tracer.cpp) ───────────────────────────────────

/** The graphics card the core traces with. */
let tracing: Promise<string | null> | null = null

/** The name of the card the core can ray trace on, or null when it can't. Asked once; `refresh` after it failed. */
export function nativeTracer(refresh = false): Promise<string | null> {
  if (!nativeOptions.tracer) return Promise.resolve(null)
  if (!tracing || refresh) tracing = traceCall({ op: 'rt_info', warm: 0 }).then(({ header }) => (header['available'] ? String(header['card']) : null)).catch(() => null)
  return tracing
}

/** One request to the tracer's core. */
export const traceCall = (header: Record<string, unknown>, ...parts: ArrayBufferView[]): Promise<NativeAnswer> => call(header, parts.length ? (parts.length === 1 ? new Uint8Array(parts[0].buffer, parts[0].byteOffset, parts[0].byteLength) : bytesOf(...parts)) : undefined)
