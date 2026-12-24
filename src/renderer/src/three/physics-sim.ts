// Rigid-body simulation (Rapier, WebAssembly), free of app state so it runs in
// unit tests. Everything here is in world pixels (three.js axes: x right, y up,
// z toward the viewer, origin at the canvas middle) and seconds; Rapier itself
// works in metres, 100 pixels to the metre, which keeps its tolerances sensible.

import type RAPIER_NS from '@dimforge/rapier3d-compat'

type Rapier = typeof RAPIER_NS
export type V3 = [number, number, number]
export type Q4 = [number, number, number, number]

/** Pixels per Rapier metre. */
export const PX = 100
/** Earth gravity in pixels per second squared. */
export const GRAVITY = 981

let rapier: Promise<Rapier> | null = null

/** Loads Rapier once (its WebAssembly is inside the module). */
export function loadPhysics(): Promise<Rapier> {
  rapier ??= import('@dimforge/rapier3d-compat').then(async (m) => {
    const R = ((m as unknown as { default?: Rapier }).default ?? m) as Rapier
    await R.init()
    return R
  })
  return rapier
}

// ── What goes in ──────────────────────────────────────────────────────────

/** A collision shape in its body's frame, pixels. Cylinders stand along y. */
export type ShapeSpec =
  | { type: 'ball'; r: number }
  | { type: 'box'; hx: number; hy: number; hz: number; round?: number }
  | { type: 'cylinder'; hh: number; r: number; round?: number }
  | { type: 'hull'; points: Float32Array }
  | { type: 'mesh'; vertices: Float32Array; indices: Uint32Array }

export interface ColliderSpec {
  shape: ShapeSpec
  /** Where it sits in the body, pixels, and how it is turned. */
  offset?: V3
  rotation?: Q4
}

export type BodyKind = 'active' | 'passive' | 'animated'

export interface BodySpec {
  id: string
  /** active: falls and collides; passive: stays put, others hit it; animated: follows `path`, pushing others. */
  kind: BodyKind
  colliders: ColliderSpec[]
  position: V3
  rotation: Q4
  /** Pixels per second, and radians per second about each world axis. */
  velocity?: V3
  spin?: V3
  /** Kilograms; without it, mass comes from `density` (kg per litre, default 1) and the shape's volume. */
  mass?: number
  density?: number
  /** 0 slides like ice, 1 grips; default 0.5. */
  friction?: number
  /** 0 is dead, 1 bounces back to the same height; default 0.2. */
  bounce?: number
  /** How fast motion and turning die away in the air, per second. */
  damping?: number
  angularDamping?: number
  /** Seconds after the start when the body joins the simulation (it waits where it is). */
  spawn?: number
  /** false: it feels gravity and fields but passes through everything (confetti, snow). */
  collide?: boolean
  /** Animated bodies: a pose per frame (missing frames hold the last). */
  path?: { position: V3; rotation: Q4 }[]
}

export type FieldKind = 'wind' | 'drag' | 'turbulence' | 'vortex' | 'attract'

export interface FieldSpec {
  kind: FieldKind
  /**
   * wind: the air's speed (px/s) along `direction`; drag: how fast speed dies (per second);
   * turbulence: gusts, pushing at up to strength × coupling px/s² (pair it with drag); vortex: swirl speed (px/s) at `radius`;
   * attract: pull in px/s² (negative pushes away).
   */
  strength: number
  direction?: V3
  /** vortex and attract: the centre; vortex turns about `direction` through it. */
  position?: V3
  /** attract and vortex: the reach, pixels (default everywhere). */
  radius?: number
  /** wind and turbulence: how quickly bodies catch up with the air, per second (default 2). */
  coupling?: number
  /** turbulence: size of the gusts, pixels (default 200). */
  scale?: number
  seed?: number
}

export interface SimSpec {
  bodies: BodySpec[]
  /** Pixels per second squared, world axes. Default straight down at Earth's pull. */
  gravity?: V3
  fps: number
  frames: number
  /** Physics steps per frame (default 4; more for small fast things). */
  substeps?: number
  fields?: FieldSpec[]
  signal?: AbortSignal
  progress?: (done: number, note?: string) => void
}

// ── What comes out ────────────────────────────────────────────────────────

export interface SimResult {
  fps: number
  frames: number
  /** Per body: 7 numbers a frame (x, y, z in pixels, then a quaternion x, y, z, w). */
  tracks: Map<string, Float32Array>
  /** Per active body: the first frame from which it no longer moves (absent if it never settles). */
  settled: Map<string, number>
  ms: number
}

const S = 1 / PX

function shapeDesc(R: Rapier, s: ShapeSpec): RAPIER_NS.ColliderDesc {
  switch (s.type) {
    case 'ball':
      return R.ColliderDesc.ball(Math.max(0.01, s.r) * S)
    case 'box': {
      const r = Math.min(s.round ?? 0, s.hx * 0.9, s.hy * 0.9, s.hz * 0.9)
      return r > 0.2
        ? R.ColliderDesc.roundCuboid((s.hx - r) * S, (s.hy - r) * S, (s.hz - r) * S, r * S)
        : R.ColliderDesc.cuboid(Math.max(0.01, s.hx) * S, Math.max(0.01, s.hy) * S, Math.max(0.01, s.hz) * S)
    }
    case 'cylinder': {
      const r = Math.min(s.round ?? 0, s.hh * 0.9, s.r * 0.9)
      return r > 0.2
        ? R.ColliderDesc.roundCylinder((s.hh - r) * S, (s.r - r) * S, r * S)
        : R.ColliderDesc.cylinder(Math.max(0.01, s.hh) * S, Math.max(0.01, s.r) * S)
    }
    case 'hull': {
      const pts = new Float32Array(s.points.length)
      for (let i = 0; i < pts.length; i++) pts[i] = s.points[i] * S
      const d = R.ColliderDesc.convexHull(pts)
      if (d) return d
      // Flat or degenerate: a ball as big as the points.
      let r = 0.01
      for (let i = 0; i < pts.length; i += 3) r = Math.max(r, Math.hypot(pts[i], pts[i + 1], pts[i + 2]))
      return R.ColliderDesc.ball(r)
    }
    case 'mesh': {
      const v = new Float32Array(s.vertices.length)
      for (let i = 0; i < v.length; i++) v[i] = s.vertices[i] * S
      return R.ColliderDesc.trimesh(v, s.indices)
    }
  }
}

// ── Noise for turbulence ──────────────────────────────────────────────────

function hash3(x: number, y: number, z: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647 + seed * 144269504) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295
}

function noise3(x: number, y: number, z: number, seed: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z)
  const f = (t: number): number => t * t * (3 - 2 * t)
  const u = f(x - xi), v = f(y - yi), w = f(z - zi)
  let out = 0
  for (let c = 0; c < 8; c++) {
    const dx = c & 1, dy = (c >> 1) & 1, dz = (c >> 2) & 1
    out += hash3(xi + dx, yi + dy, zi + dz, seed) * (dx ? u : 1 - u) * (dy ? v : 1 - v) * (dz ? w : 1 - w)
  }
  return out * 2 - 1
}

const norm = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1
  return [v[0] / l, v[1] / l, v[2] / l]
}

/** The push a field gives a body, as an acceleration in px/s². */
export function fieldAccel(f: FieldSpec, p: V3, v: V3, t: number): V3 {
  const k = f.coupling ?? 2
  switch (f.kind) {
    case 'wind': {
      const d = norm(f.direction ?? [1, 0, 0])
      return [k * (d[0] * f.strength - v[0]), k * (d[1] * f.strength - v[1]), k * (d[2] * f.strength - v[2])]
    }
    case 'drag':
      return [-f.strength * v[0], -f.strength * v[1], -f.strength * v[2]]
    case 'turbulence': {
      const sc = Math.max(1, f.scale ?? 200), seed = f.seed ?? 1
      const x = p[0] / sc, y = p[1] / sc, z = p[2] / sc, tt = t * 0.7
      const air: V3 = [
        noise3(x, y + tt, z, seed) * f.strength,
        noise3(x + 31.7, y, z + tt, seed) * f.strength,
        noise3(x + tt, y + 57.3, z, seed) * f.strength
      ]
      // Gusts push; slowing down is the drag field's job, so turbulence doesn't hold things in the air.
      return [k * air[0], k * air[1], k * air[2]]
    }
    case 'vortex': {
      const c = f.position ?? [0, 0, 0], a = norm(f.direction ?? [0, 1, 0])
      const r: V3 = [p[0] - c[0], p[1] - c[1], p[2] - c[2]]
      const along = r[0] * a[0] + r[1] * a[1] + r[2] * a[2]
      const rad: V3 = [r[0] - a[0] * along, r[1] - a[1] * along, r[2] - a[2] * along]
      const dist = Math.hypot(rad[0], rad[1], rad[2])
      if (dist < 1e-3) return [0, 0, 0]
      const R = f.radius ?? 300
      const fall = dist > R * 3 ? 0 : Math.exp(-((dist - R) * (dist - R)) / (2 * R * R))
      const tan = norm([a[1] * rad[2] - a[2] * rad[1], a[2] * rad[0] - a[0] * rad[2], a[0] * rad[1] - a[1] * rad[0]])
      // Steer toward the swirl's speed, and pull in enough to keep circling.
      const target = f.strength * fall
      const vt = v[0] * tan[0] + v[1] * tan[1] + v[2] * tan[2]
      const pull = (vt * vt) / dist
      return [k * (target - vt) * tan[0] - (pull * rad[0]) / dist, k * (target - vt) * tan[1] - (pull * rad[1]) / dist, k * (target - vt) * tan[2] - (pull * rad[2]) / dist]
    }
    case 'attract': {
      const c = f.position ?? [0, 0, 0]
      const d: V3 = [c[0] - p[0], c[1] - p[1], c[2] - p[2]]
      const dist = Math.hypot(d[0], d[1], d[2])
      if (dist < 1) return [0, 0, 0]
      const R = f.radius
      const fall = R ? Math.max(0, 1 - dist / R) : 1
      const a = f.strength * fall
      return [(d[0] / dist) * a, (d[1] / dist) * a, (d[2] / dist) * a]
    }
  }
}

// ── The simulation ────────────────────────────────────────────────────────

const yieldNow = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

export class SimError extends Error {}

/** Runs the bodies for `frames` frames and records where each one is every frame. */
export async function simulate(spec: SimSpec): Promise<SimResult> {
  const R = await loadPhysics()
  const t0 = performance.now()
  const fps = spec.fps, frames = Math.max(1, Math.round(spec.frames))
  const sub = Math.max(1, Math.min(16, Math.round(spec.substeps ?? 4)))
  const dt = 1 / (fps * sub)
  const g = spec.gravity ?? [0, -GRAVITY, 0]
  const world = new R.World({ x: g[0] * S, y: g[1] * S, z: g[2] * S })
  world.timestep = dt
  world.integrationParameters.numSolverIterations = 8
  const fields = spec.fields ?? []
  const tracks = new Map<string, Float32Array>()
  const settled = new Map<string, number>()
  const live: { spec: BodySpec; body: RAPIER_NS.RigidBody | null; out: Float32Array; still: number }[] = []

  const make = (b: BodySpec): RAPIER_NS.RigidBody => {
    const desc =
      b.kind === 'active' ? R.RigidBodyDesc.dynamic() : b.kind === 'animated' ? R.RigidBodyDesc.kinematicPositionBased() : R.RigidBodyDesc.fixed()
    desc.setTranslation(b.position[0] * S, b.position[1] * S, b.position[2] * S)
    desc.setRotation({ x: b.rotation[0], y: b.rotation[1], z: b.rotation[2], w: b.rotation[3] })
    if (b.kind === 'active') {
      const v = b.velocity ?? [0, 0, 0], w = b.spin ?? [0, 0, 0]
      desc.setLinvel(v[0] * S, v[1] * S, v[2] * S).setAngvel({ x: w[0], y: w[1], z: w[2] })
      desc.setLinearDamping(b.damping ?? 0.05).setAngularDamping(b.angularDamping ?? 0.1)
      desc.setCcdEnabled(b.collide !== false)
    }
    const body = world.createRigidBody(desc)
    const each = b.mass !== undefined ? b.mass / Math.max(1, b.colliders.length) : undefined
    for (const c of b.colliders) {
      const cd = shapeDesc(R, c.shape)
      if (c.offset) cd.setTranslation(c.offset[0] * S, c.offset[1] * S, c.offset[2] * S)
      if (c.rotation) cd.setRotation({ x: c.rotation[0], y: c.rotation[1], z: c.rotation[2], w: c.rotation[3] })
      cd.setFriction(b.friction ?? 0.5).setRestitution(b.bounce ?? 0.2)
      cd.setFrictionCombineRule(R.CoefficientCombineRule.Average).setRestitutionCombineRule(R.CoefficientCombineRule.Max)
      // Density in kg per litre: Rapier's unit volume is a cubic metre.
      if (each !== undefined) cd.setMass(Math.max(1e-4, each))
      else cd.setDensity(Math.max(1e-3, b.density ?? 1) * 1000)
      if (b.collide === false) cd.setCollisionGroups(0)
      world.createCollider(cd, body)
    }
    return body
  }

  for (const b of spec.bodies) {
    if (!b.colliders.length) throw new SimError(`${b.id} has nothing to collide with.`)
    const out = new Float32Array(frames * 7)
    tracks.set(b.id, out)
    live.push({ spec: b, body: (b.spawn ?? 0) <= 0 ? make(b) : null, out, still: 0 })
  }

  const pathPose = (b: BodySpec, f: number): { position: V3; rotation: Q4 } | null => {
    const p = b.path
    if (!p?.length) return null
    return p[Math.min(p.length - 1, Math.max(0, f))]
  }

  const record = (f: number): void => {
    for (const l of live) {
      const o = f * 7
      if (!l.body) {
        const b = l.spec
        l.out.set([b.position[0], b.position[1], b.position[2], b.rotation[0], b.rotation[1], b.rotation[2], b.rotation[3]], o)
        continue
      }
      const p = l.body.translation(), q = l.body.rotation()
      l.out.set([p.x * PX, p.y * PX, p.z * PX, q.x, q.y, q.z, q.w], o)
      if (l.spec.kind === 'active' && !settled.has(l.spec.id)) {
        const v = l.body.linvel(), w = l.body.angvel()
        const moving = l.body.isSleeping() ? false : Math.hypot(v.x, v.y, v.z) * PX > 2 || Math.hypot(w.x, w.y, w.z) > 0.05
        l.still = moving ? 0 : l.still + 1
        // Still for half a second: settled from the frame it stopped.
        if (l.still >= Math.ceil(fps / 2)) settled.set(l.spec.id, f - l.still + 1)
      }
    }
  }

  record(0)
  for (let f = 1; f < frames; f++) {
    if (spec.signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    const tFrame = f / fps
    for (const l of live) if (!l.body && (l.spec.spawn ?? 0) <= tFrame - 1 / fps + 1e-9) l.body = make(l.spec)
    for (let s = 0; s < sub; s++) {
      const t = (f - 1) / fps + (s + 1) * dt
      for (const l of live) {
        const b = l.body
        if (!b) continue
        if (l.spec.kind === 'animated') {
          const a = pathPose(l.spec, f - 1), z = pathPose(l.spec, f)
          if (a && z) {
            const u = (s + 1) / sub
            b.setNextKinematicTranslation({
              x: (a.position[0] + (z.position[0] - a.position[0]) * u) * S,
              y: (a.position[1] + (z.position[1] - a.position[1]) * u) * S,
              z: (a.position[2] + (z.position[2] - a.position[2]) * u) * S
            })
            b.setNextKinematicRotation(slerp(a.rotation, z.rotation, u))
          }
          continue
        }
        if (l.spec.kind !== 'active' || !fields.length) continue
        if (b.isSleeping() && fields.every((x) => x.kind === 'drag')) continue
        const pp = b.translation(), vv = b.linvel()
        const p: V3 = [pp.x * PX, pp.y * PX, pp.z * PX], v: V3 = [vv.x * PX, vv.y * PX, vv.z * PX]
        let ax = 0, ay = 0, az = 0
        for (const fd of fields) {
          const a = fieldAccel(fd, p, v, t)
          ax += a[0]; ay += a[1]; az += a[2]
        }
        const m = b.mass()
        b.resetForces(false)
        b.addForce({ x: ax * S * m, y: ay * S * m, z: az * S * m }, true)
      }
      world.step()
    }
    record(f)
    if (f % 15 === 0) {
      spec.progress?.(f / frames, `frame ${f} of ${frames}`)
      await yieldNow()
    }
  }
  world.free()
  return { fps, frames, tracks, settled, ms: Math.round(performance.now() - t0) }
}

export function slerp(a: Q4, b: Q4, u: number): { x: number; y: number; z: number; w: number } {
  let [bx, by, bz, bw] = b
  let d = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw
  if (d < 0) {
    bx = -bx; by = -by; bz = -bz; bw = -bw; d = -d
  }
  if (d > 0.9995) {
    const x = a[0] + (bx - a[0]) * u, y = a[1] + (by - a[1]) * u, z = a[2] + (bz - a[2]) * u, w = a[3] + (bw - a[3]) * u
    const l = Math.hypot(x, y, z, w) || 1
    return { x: x / l, y: y / l, z: z / l, w: w / l }
  }
  const th = Math.acos(d), s = Math.sin(th)
  const ka = Math.sin((1 - u) * th) / s, kb = Math.sin(u * th) / s
  return { x: a[0] * ka + bx * kb, y: a[1] * ka + by * kb, z: a[2] * ka + bz * kb, w: a[3] * ka + bw * kb }
}

// ── Emitters ──────────────────────────────────────────────────────────────

/** A small seeded random generator (mulberry32). */
export function rng(seed: number): () => number {
  let a = (seed | 0) || 1
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface EmitSpec {
  count: number
  /** Seconds: the first one leaves at `start`, the last at `end` (all at once if they match). */
  start: number
  end: number
  /** Where they leave from: a box around `at` (half sizes), world pixels. */
  at: V3
  area?: V3
  /** Speed, px/s, along `direction`, spread by up to `spread` degrees, and ± `jitter` of the speed. */
  speed?: number
  direction?: V3
  spread?: number
  jitter?: number
  /** Turning speed, degrees per second at most, about random axes. */
  spin?: number
  /** Start turned at random. Default true. */
  tumble?: boolean
  /** Size from `size[0]` to `size[1]` times the original. */
  size?: [number, number]
  seed?: number
}

export interface Emitted {
  position: V3
  rotation: Q4
  velocity: V3
  spin: V3
  spawn: number
  scale: number
}

/** Where, when and how fast each emitted copy starts. */
export function planEmit(e: EmitSpec): Emitted[] {
  const r = rng(e.seed ?? 7)
  const n = Math.max(0, Math.round(e.count))
  const area = e.area ?? [0, 0, 0]
  const dir = norm(e.direction ?? [0, -1, 0])
  const spread = ((e.spread ?? 0) * Math.PI) / 180
  // Two axes across the direction, for the spread cone.
  const helper: V3 = Math.abs(dir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
  const u = norm([dir[1] * helper[2] - dir[2] * helper[1], dir[2] * helper[0] - dir[0] * helper[2], dir[0] * helper[1] - dir[1] * helper[0]])
  const w: V3 = [dir[1] * u[2] - dir[2] * u[1], dir[2] * u[0] - dir[0] * u[2], dir[0] * u[1] - dir[1] * u[0]]
  const out: Emitted[] = []
  for (let i = 0; i < n; i++) {
    const spawn = n === 1 ? e.start : e.start + ((e.end - e.start) * i) / (n - 1)
    const position: V3 = [e.at[0] + (r() * 2 - 1) * area[0], e.at[1] + (r() * 2 - 1) * area[1], e.at[2] + (r() * 2 - 1) * area[2]]
    // Uniform over the spherical cap of the spread.
    const cosT = 1 - r() * (1 - Math.cos(spread)), sinT = Math.sqrt(Math.max(0, 1 - cosT * cosT)), ph = r() * Math.PI * 2
    const d: V3 = [
      dir[0] * cosT + (u[0] * Math.cos(ph) + w[0] * Math.sin(ph)) * sinT,
      dir[1] * cosT + (u[1] * Math.cos(ph) + w[1] * Math.sin(ph)) * sinT,
      dir[2] * cosT + (u[2] * Math.cos(ph) + w[2] * Math.sin(ph)) * sinT
    ]
    const sp = (e.speed ?? 0) * (1 + (r() * 2 - 1) * (e.jitter ?? 0))
    const s = ((e.spin ?? 0) * Math.PI) / 180
    const spin: V3 = [(r() * 2 - 1) * s, (r() * 2 - 1) * s, (r() * 2 - 1) * s]
    let rotation: Q4 = [0, 0, 0, 1]
    if (e.tumble !== false) {
      // A uniformly random turn (Shoemake).
      const a = r(), b = r() * Math.PI * 2, c = r() * Math.PI * 2
      rotation = [Math.sqrt(1 - a) * Math.sin(b), Math.sqrt(1 - a) * Math.cos(b), Math.sqrt(a) * Math.sin(c), Math.sqrt(a) * Math.cos(c)]
    }
    const [lo, hi] = e.size ?? [1, 1]
    out.push({ position, rotation, velocity: [d[0] * sp, d[1] * sp, d[2] * sp], spin, spawn, scale: lo + (hi - lo) * r() })
  }
  return out
}
