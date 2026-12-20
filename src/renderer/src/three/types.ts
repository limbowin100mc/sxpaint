// Plain-data model of a 3D layer. Everything here is JSON-safe so it can be
// saved in .sxp files and snapshotted for undo.

export type PrimitiveShape =
  | 'cube' | 'sphere' | 'cylinder' | 'cone' | 'torus'
  | 'capsule' | 'pyramid' | 'hemisphere' | 'tube' | 'gem'
  | 'plane' | 'star' | 'gear' | 'spring'

/** Shapes built from data the object carries: an outline, a profile or a path. */
export type BuiltShape = 'doodle' | 'lathe' | 'sweep'

export type ShapeId = PrimitiveShape | BuiltShape

export type Finish =
  | 'matte' | 'gloss' | 'dull-metal' | 'polished-metal'
  | 'soft-plastic' | 'clay' | 'rubber' | 'velvet' | 'pearl' | 'glass' | 'satin-metal' | 'chrome' | 'glow'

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

/** Colors blended across an object's front, in place of its single color. */
export interface GradientData {
  kind: 'linear' | 'radial'
  /** Colors along the ramp; `at` runs from 0 to 1. */
  stops: { at: number; color: string }[]
  /** Linear only: direction in degrees. 0 runs left to right, 90 top to bottom. */
  angle?: number
  /** Radial only: center as fractions of the object's width and height (y down), and radius as a fraction of its width. */
  cx?: number
  cy?: number
  r?: number
}

export type PatternKind = 'stripes' | 'dots' | 'checker' | 'grid' | 'zigzag'

/** A repeating two-color print on the surface; the first color is the object's own. */
export interface PatternData {
  kind: PatternKind
  /** The second color. */
  color: string
  /** How many repeats across the object. Default 6. */
  scale?: number
  /** Degrees. Default 0. */
  angle?: number
  /** Share of each repeat taken by the second color, 0 to 1. Default 0.5. */
  ratio?: number
}

export type SurfaceKind = 'grain' | 'brushed' | 'hammered' | 'fabric' | 'ribbed'

/** Fine relief that catches the light: it changes shading, not the silhouette. */
export interface SurfaceData {
  kind: SurfaceKind
  /** 0 to 1. Default 0.5. */
  strength?: number
  /** Repeats across the object. Default depends on the kind. */
  scale?: number
}

export type SweepSection = 'round' | 'ribbon' | 'square'

/** Bends, twists or tapers the finished shape along its height. */
export interface DeformData {
  /** Degrees the shape curls over its height. 360 closes a strip into a ring. */
  bend?: number
  /** Which way it curls: x toward its right (default), z toward the viewer. */
  axis?: 'x' | 'z'
  /** Degrees the top is turned against the bottom. */
  twist?: number
  /** Width of the top relative to the bottom: 1 unchanged, 0 a point, 2 flared. */
  taper?: number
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
  /** Outlines cut out of a doodle, in the same coordinates as `points`. */
  holes?: Vec2[][]
  edge?: DoodleEdge
  /** Painted across the front instead of `color`. */
  gradient?: GradientData
  /**
   * Corner radius in pixels. Cubes, cylinders, cones, tubes, domes and lathes
   * get rounded edges; on a doodle it rounds the outline's corners.
   */
  round?: number
  /**
   * Doodle: size of the rounded (soft) or chamfered (sharp) edge in pixels,
   * cut inside the outline so the silhouette stays exactly as drawn. Without
   * it the doodle keeps its original automatic edge.
   */
  bevel?: number
  /** Lathe: the outline turned around the vertical axis. x is the radius, y the height above the base, in pixels. */
  profile?: Vec2[]
  /** Sweep: the centre line, relative to the object's center, doc pixels (y down, z toward the viewer). */
  path?: Vec3[]
  /**
   * Sweep: where the object's center lies in the coordinates the path was
   * given in. `path` plus this is the path as given, around its anchor.
   */
  origin?: Vec3
  /** Lathe and sweep: run a smooth curve through the points. Default true for a sweep, false for a lathe. */
  smooth?: boolean
  /** Sweep: shape of the cross-section. Default round. */
  section?: SweepSection
  /** Sweep: width of the cross-section in pixels (the diameter of a round one). */
  sectionWidth?: number
  /** Sweep: thickness of a ribbon or square cross-section in pixels. */
  sectionHeight?: number
  /** Sweep: joins the end back to the start. */
  closed?: boolean
  /** Sweep: size of the far end relative to the start (0 a point, 1 unchanged). */
  taper?: number
  /** Sweep: degrees the cross-section is turned around the path. */
  roll?: number
  /** Sweep: degrees the cross-section turns from start to end. */
  twist?: number
  deform?: DeformData
  /** Light the surface gives off, 0 upward. Above 1 it blooms in a high-quality render. */
  glow?: number
  /** 0 to 1. Below 1 the object is see-through. */
  opacity?: number
  pattern?: PatternData
  surface?: SurfaceData
  /** false hides the object: it isn't drawn, casts no shadow, can't be picked and isn't exported. Default true. */
  visible?: boolean
  /** The group the object belongs to. Its position, rotation and size are then in the group's own space. */
  parent?: string
  /** true: the object can't be picked or dragged on the canvas (the panel and the AI can still change it). */
  locked?: boolean
  /** Version 4: changes applied to the finished shape, in order (booleans, arrays, mirrors, shells, smoothing, rounding). */
  modifiers?: ModifierData[]
  /** Version 4: the Bézier curve the outline (doodle) or centre line (sweep) was made from, kept so it can be edited as a curve. */
  curve?: CurveData
}

export type ModifierKind = 'boolean' | 'array' | 'mirror' | 'solidify' | 'subdivision' | 'bevel'
export type BooleanOp = 'difference' | 'union' | 'intersect'
export type Axis = 'x' | 'y' | 'z'

/**
 * One step of an object's modifier stack. Lengths are pixels and directions
 * use the object's own axes as if it were unturned: x right, y down, z toward
 * the viewer, measured from the object's centre.
 */
export interface ModifierData {
  id: string
  kind: ModifierKind
  /** false switches the step off without removing it. */
  enabled?: boolean
  /** Boolean: what the other object does to this one. */
  operation?: BooleanOp
  /** Boolean: the object or group used (a group counts as all its objects). */
  object?: string
  /** Array: how many copies in all, the original included. */
  count?: number
  /** Array: in a line (offset per copy), around an axis, or along a curve. */
  mode?: 'linear' | 'radial' | 'curve'
  /** Array (linear): the move from one copy to the next. */
  offset?: Vec3
  /** Array (radial): the axis turned around. Mirror uses `axes`. */
  axis?: Axis
  /** Array (radial): degrees the copies spread over. Default 360. */
  angle?: number
  /** Array (radial): the point turned around, relative to the object's centre. */
  center?: Vec3
  /** Array (curve): the line the copies follow, relative to the object's centre. */
  path?: Vec3[]
  /** Array (curve): turn each copy to follow the line. Default true. */
  align?: boolean
  /** Mirror: the axes mirrored across, through the object's centre. */
  axes?: Axis[]
  /** Solidify: shell thickness, pixels. Inward. */
  thickness?: number
  /** Subdivision: smoothing steps, 1 to 4. */
  levels?: number
  /** Subdivision: edges sharper than this many degrees stay sharp. Absent: everything smooths. */
  sharp?: number
  /** Bevel: how wide the rounding of sharp edges is, pixels. */
  width?: number
}

/** A point of a Bézier curve, with optional handles relative to the point (doc pixels, y down). */
export interface CurvePoint {
  x: number
  y: number
  z?: number
  in?: Vec3
  out?: Vec3
}

export interface CurveData {
  points: CurvePoint[]
  closed?: boolean
}

/**
 * A group of objects (and other groups) that moves, turns and scales as one,
 * around its pivot. Its children keep their own coordinates: with the group
 * at rest (position at the pivot, no rotation, scale 1) they sit exactly where
 * those coordinates say, so grouping never moves anything.
 */
export interface GroupData {
  id: string
  name: string
  /** The group this group belongs to. */
  parent?: string
  /** Where the pivot is now, doc pixels (z toward the viewer). Moving the group moves this. */
  position: Vec3
  /** The point the group turns and scales around, in its children's coordinates. Set when the group is made. */
  pivot: Vec3
  /** Radians, three.js convention, like an object's. */
  rotation: Vec3
  /** Uniform scale. 1 is the children's own size. */
  scale: number
  visible?: boolean
  locked?: boolean
  /** Panel only: its children are folded away in the outliner. */
  collapsed?: boolean
}

/** A light placed in the scene, on top of the lighting preset. */
export type LightKind = 'point' | 'spot' | 'area' | 'sun'

export interface LightData {
  id: string
  name: string
  kind: LightKind
  /** Where the light is, doc pixels (z toward the viewer). A sun uses only its direction toward `target`. */
  position: Vec3
  /** The point a spot, area light or sun aims at, doc pixels. */
  target: Vec3
  color: string
  /** Strength. 1 lights things about as brightly as the Studio key light does at the canvas, from the camera's distance. */
  power: number
  /** Point, spot and sun: size of the light for soft shadows, pixels (sun: degrees). 0 gives hard shadows. */
  radius: number
  /** Area light: size of the panel, pixels. */
  width: number
  height: number
  /** Spot: full cone angle, degrees. */
  angle: number
  /** Spot: softness of the cone's edge, 0 to 1. */
  blend: number
  /** Point, spot and sun: casts shadows. Area lights don't cast shadows yet. */
  shadows: boolean
  visible?: boolean
}

export const LIGHT_KINDS: { id: LightKind; label: string }[] = [
  { id: 'point', label: 'Point' },
  { id: 'spot', label: 'Spot' },
  { id: 'area', label: 'Area' },
  { id: 'sun', label: 'Sun' }
]

/** An HDR or EXR picture of the surroundings: it lights the scene and shows in reflections. */
export interface HdriData {
  /** The file, as an absolute path. */
  path: string
  /** Turns the surroundings around the vertical axis, degrees. */
  rotation: number
  /** Strength of its light and reflections. 1 as recorded. */
  intensity: number
  /** Draws the picture behind the objects instead of leaving the layer transparent. */
  background: boolean
}

export interface LightingState {
  preset: string
  /** Where the key light comes from on screen: 0 = top, 90 = right (degrees). */
  direction: number
  /** Multiplier on every light, 0-2. */
  intensity: number
  shadows: boolean
  /** Surroundings from a picture, in place of the preset's own. The preset's lights stay (choose the "None" preset to turn them off). */
  hdri?: HdriData
}

export type RenderQuality = 'standard' | 'high'

/**
 * How rendered light becomes screen colours (Blender calls this the view transform).
 * neutral: Khronos PBR Neutral, true to the colours you pick (the default).
 * agx: AgX, a filmic curve that keeps very bright parts from clipping and holds their colour.
 * standard: no curve; light above white clips, as in Blender's Standard view.
 */
export type ViewTransform = 'neutral' | 'agx' | 'standard'

export const VIEW_TRANSFORMS: { id: ViewTransform; label: string }[] = [
  { id: 'neutral', label: 'Neutral' },
  { id: 'agx', label: 'AgX' },
  { id: 'standard', label: 'Standard' }
]

/** How a 3D layer is rendered. `standard` is one fast pass; `high` adds soft shadows, contact shading and glow. */
export interface RenderSettings {
  quality: RenderQuality
  /** High quality: passes averaged together, 8 to 256. More is smoother and slower. */
  samples: number
  /** High quality: how strongly parts darken where they sit close together, 0 to 1. */
  contact: number
  /** High quality: softness of shadow edges, degrees of the light's apparent size, 0 to 30. */
  softness: number
  /** High quality: how dark the shadows that parts cast on each other are, 0 to 1. */
  shadow: number
  /** High quality: strength of the halo around bright and glowing parts, 0 to 3. */
  bloom: number
  /** High quality: how far the halo spreads, 0 to 1. */
  bloomRadius: number
  /** Both qualities: the view transform. */
  view: ViewTransform
  /** Both qualities: exposure in stops on top of the lighting preset's, -4 to 4. 1 doubles the light. */
  exposure: number
}

export interface ViewState {
  /** Orbit angles of the 3D view, degrees. 0/0 is the flat canvas view. */
  yaw: number
  pitch: number
  /** Camera distance as a zoom: 2 is twice as close. Default 1. */
  zoom?: number
  /** Where the camera looks, doc pixels from the canvas centre (x right, y down). Default 0. */
  panX?: number
  panY?: number
  /**
   * Lens in millimetres, on full-frame film (24 mm tall). The camera moves so the canvas plane stays
   * framed the same: short lenses exaggerate depth, long ones flatten it
   * (1000 mm is close to an orthographic view). Default 48.
   */
  lens?: number
  /** Turns the camera around its view direction, degrees. Default 0. */
  roll?: number
}

/** The lens that matches the original fixed 28 degree view. */
export const DEFAULT_LENS = 48

export interface SceneData {
  /** See three/migrate.ts for what each version changed. */
  version: number
  objects: ObjectData[]
  /** Version 3: groups and light objects. Version 4: modifiers and curves on objects. */
  groups?: GroupData[]
  lights?: LightData[]
  lighting: LightingState
  view: ViewState
  /** Absent in files saved before high-quality rendering existed: those keep the standard render. */
  render?: RenderSettings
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
  { id: 'gem', label: 'Gem' },
  { id: 'plane', label: 'Plane' },
  { id: 'star', label: 'Star' },
  { id: 'gear', label: 'Gear' },
  { id: 'spring', label: 'Spring' }
]

export const SHAPE_LABELS: Record<ShapeId, string> = {
  ...(Object.fromEntries(PRIMITIVES.map((p) => [p.id, p.label])) as Record<PrimitiveShape, string>),
  doodle: 'Doodle',
  lathe: 'Lathe',
  sweep: 'Sweep'
}

/** Shapes whose edges `round` can soften. */
export const ROUNDABLE: ShapeId[] = ['cube', 'cylinder', 'cone', 'tube', 'hemisphere', 'lathe', 'doodle']

export const FINISHES: { id: Finish; label: string }[] = [
  { id: 'matte', label: 'Matte' },
  { id: 'gloss', label: 'Gloss' },
  { id: 'soft-plastic', label: 'Soft plastic' },
  { id: 'clay', label: 'Clay' },
  { id: 'rubber', label: 'Rubber' },
  { id: 'velvet', label: 'Velvet' },
  { id: 'pearl', label: 'Pearl' },
  { id: 'glass', label: 'Glass' },
  { id: 'dull-metal', label: 'Dull metal' },
  { id: 'satin-metal', label: 'Satin metal' },
  { id: 'polished-metal', label: 'Polished metal' },
  { id: 'chrome', label: 'Chrome' },
  { id: 'glow', label: 'Glow' }
]

export const PATTERNS: { id: PatternKind; label: string }[] = [
  { id: 'stripes', label: 'Stripes' },
  { id: 'dots', label: 'Dots' },
  { id: 'checker', label: 'Checker' },
  { id: 'grid', label: 'Grid' },
  { id: 'zigzag', label: 'Zigzag' }
]

export const SURFACES: { id: SurfaceKind; label: string }[] = [
  { id: 'grain', label: 'Grain' },
  { id: 'brushed', label: 'Brushed' },
  { id: 'hammered', label: 'Hammered' },
  { id: 'fabric', label: 'Fabric' },
  { id: 'ribbed', label: 'Ribbed' }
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
  gem: { w: 1, h: 1, d: 1 },
  plane: { w: 1, h: 1, d: 0.01 },
  star: { w: 1, h: 0.95, d: 0.25 },
  gear: { w: 1, h: 1, d: 0.25 },
  spring: { w: 0.6, h: 1, d: 0.6 }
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
  plane: { x: 0, y: 0, z: 0 },
  star: { x: 0.2, y: -0.3, z: 0 },
  gear: { x: 0.2, y: -0.3, z: 0 },
  spring: { x: 0.25, y: 0, z: 0 },
  doodle: { x: 0, y: 0, z: 0 },
  lathe: { x: 0.3, y: 0, z: 0 },
  sweep: { x: 0, y: 0, z: 0 }
}

export const DEFAULT_LIGHTING: LightingState = { preset: 'Studio', direction: 315, intensity: 1, shadows: true }

/** The render a scene gets when its file says nothing about it (files from before high quality existed). */
export const STANDARD_RENDER: RenderSettings = {
  quality: 'standard', samples: 48, contact: 0.85, softness: 7, shadow: 0.9, bloom: 0.7, bloomRadius: 0.55, view: 'neutral', exposure: 0
}

/** The render new 3D layers start with. */
export const DEFAULT_RENDER: RenderSettings = { ...STANDARD_RENDER, quality: 'high' }
