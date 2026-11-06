// Plain-data model of a 3D layer. Everything here is JSON-safe so it can be
// saved in .sxp files and snapshotted for undo.

export type PrimitiveShape =
  | 'cube' | 'sphere' | 'cylinder' | 'cone' | 'torus'
  | 'capsule' | 'pyramid' | 'hemisphere' | 'tube' | 'gem'

export type ShapeId = PrimitiveShape | 'doodle'

export type Finish = 'matte' | 'gloss' | 'dull-metal' | 'polished-metal'

export type DoodleEdge = 'sharp' | 'soft'

export interface Vec2 {
  x: number
  y: number
}

export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface ObjectData {
  id: string
  name: string
  shape: ShapeId
  /** Document pixels; z is depth, positive toward the viewer. */
  position: Vec3
  /** World-space Euler angles in radians (three.js convention, y up). */
  rotation: Vec3
  /** Bounding-box size in document pixels. */
  size: { w: number; h: number; d: number }
  color: string
  finish: Finish
  /** Doodle outline, relative to its own center, doc pixels (y down). */
  points?: Vec2[]
  edge?: DoodleEdge
}

export interface LightingState {
  preset: string
  /** Where the key light comes from on screen: 0 = top, 90 = right (degrees). */
  direction: number
  /** Multiplier on every light, 0-2. */
  intensity: number
  shadows: boolean
}

export interface ViewState {
  /** Orbit angles of the 3D view, degrees. 0/0 is the flat canvas view. */
  yaw: number
  pitch: number
}

export interface SceneData {
  version: 1
  objects: ObjectData[]
  lighting: LightingState
  view: ViewState
}

export const PRIMITIVES: { id: PrimitiveShape; label: string }[] = [
  { id: 'cube', label: 'Cube' },
  { id: 'sphere', label: 'Sphere' },
  { id: 'cylinder', label: 'Cylinder' },
  { id: 'cone', label: 'Cone' },
  { id: 'torus', label: 'Donut' },
  { id: 'capsule', label: 'Capsule' },
  { id: 'pyramid', label: 'Pyramid' },
  { id: 'hemisphere', label: 'Dome' },
  { id: 'tube', label: 'Tube' },
  { id: 'gem', label: 'Gem' }
]

export const SHAPE_LABELS: Record<ShapeId, string> = {
  ...(Object.fromEntries(PRIMITIVES.map((p) => [p.id, p.label])) as Record<PrimitiveShape, string>),
  doodle: 'Doodle'
}

export const FINISHES: { id: Finish; label: string }[] = [
  { id: 'matte', label: 'Matte' },
  { id: 'gloss', label: 'Gloss' },
  { id: 'dull-metal', label: 'Dull metal' },
  { id: 'polished-metal', label: 'Polished metal' }
]

/** Natural proportions of each primitive (largest of w/h is 1). */
export const NATURAL: Record<PrimitiveShape, { w: number; h: number; d: number }> = {
  cube: { w: 1, h: 1, d: 1 },
  sphere: { w: 1, h: 1, d: 1 },
  cylinder: { w: 0.8, h: 1, d: 0.8 },
  cone: { w: 0.9, h: 1, d: 0.9 },
  torus: { w: 1, h: 1, d: 0.3 },
  capsule: { w: 0.5, h: 1, d: 0.5 },
  pyramid: { w: 1, h: 0.85, d: 1 },
  hemisphere: { w: 1, h: 0.5, d: 1 },
  tube: { w: 0.9, h: 1, d: 0.9 },
  gem: { w: 1, h: 1, d: 1 }
}

/** A slight three-quarter tilt so new objects read as 3D at a glance. */
export const DEFAULT_TILT: Record<ShapeId, Vec3> = {
  cube: { x: 0.36, y: -0.62, z: 0 },
  sphere: { x: 0, y: 0, z: 0 },
  cylinder: { x: 0.42, y: 0, z: 0 },
  cone: { x: 0.3, y: 0, z: 0 },
  torus: { x: 0.5, y: 0, z: 0 },
  capsule: { x: 0.3, y: 0, z: -0.25 },
  pyramid: { x: 0.3, y: -0.5, z: 0 },
  hemisphere: { x: 0.35, y: 0, z: 0 },
  tube: { x: 0.55, y: 0, z: 0 },
  gem: { x: 0.25, y: 0.4, z: 0 },
  doodle: { x: 0, y: 0, z: 0 }
}

export const DEFAULT_LIGHTING: LightingState = { preset: 'Studio', direction: 315, intensity: 1, shadows: true }
