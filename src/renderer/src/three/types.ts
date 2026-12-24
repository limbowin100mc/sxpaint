import type { NodeGraph } from './nodes'
// Plain-data model of a 3D layer. Everything here is JSON-safe so it can be
// saved in .sxp files and snapshotted for undo.

export type PrimitiveShape =
  | 'cube' | 'sphere' | 'cylinder' | 'cone' | 'torus'
  | 'capsule' | 'pyramid' | 'hemisphere' | 'tube' | 'gem'
  | 'plane' | 'star' | 'gear' | 'spring'

/** Shapes built from data the object carries: an outline, a profile or a path. */
export type BuiltShape = 'doodle' | 'lathe' | 'sweep' | 'mesh'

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

/** A point of a surface curve, doc pixels (y down, z toward the viewer). */
export interface SurfacePoint {
  x: number
  y: number
  z?: number
  /** A corner: the surface bends sharply here instead of running on smoothly. */
  sharp?: boolean
  /** Rounds the corner over this many pixels either side. */
  round?: number
}

export interface SurfaceCurve {
  points: SurfacePoint[]
  /** The whole curve is a sharp line of the surface, rounded over `round` pixels either side. */
  sharp?: boolean
  round?: number
}

/** An opening cut in a surface (three/panel-cut.ts), in the same frame as its curves. */
export interface LoftCut {
  outline: Vec3[]
  dir: Vec3
  gap: number
  edge: number
  lip: number
  cell: number
}

/** The curves a surface was made from (three/loft.ts), measured from the object's centre at the size it was built. */
export interface LoftData {
  /** Section curves, in order. The surface runs through all of them. */
  curves: SurfaceCurve[]
  /** Curves across the sections, which the surface follows between them. */
  guides?: SurfaceCurve[]
  /** Each curve is a closed loop. */
  closed?: boolean
  /** The last curve joins the first. */
  loop?: boolean
  /** Straight between curves instead of smooth. */
  straight?: boolean
  mirror?: 'x' | 'y' | 'z'
  /** Where the mirror plane is. */
  mirrorAt?: number
  /** Pixels the inner side lies behind the outer one; 0 or absent is a single sheet. */
  thickness?: number
  /** Closed curves: close the first and last with a flat face. */
  caps?: boolean
  /** Size of a face, pixels. */
  detail?: number
  /** Turns the surface inside out. */
  flip?: boolean
  /** Doors and hoods cut out of it, in order. */
  cuts?: LoftCut[]
  /** The object's size when it was built: a resized object scales its curves. */
  built?: { w: number; h: number; d: number }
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
  /** A cube with true sharp edges, as the 3D space adds them; without it a plain cube has slightly soft ones. `round` wins. */
  sharp?: boolean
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
  /** Version 5: physical settings on top of the finish, which acts as the preset. */
  material?: MaterialData
  /** Version 6, shape 'mesh': the imported triangles (three/mesh-store.ts), fitted to a unit box. */
  mesh?: string
  /** Version 7: paint layers over the material, on a model with unique UVs (three/paint.ts). */
  paint?: PaintData
  /** Version 11, shape 'plane': a picture (three/pictures.ts) on its face, its alpha cutting the outline: a 2D layer standing in 3D. */
  card?: string
  /**
   * Version 8: multiresolution. `mesh` is the sculpted surface, `levels`
   * Catmull-Clark steps over the `cage` (a mesh id, in the same unit frame).
   * Editing the cage carries the sculpted detail along.
   */
  multires?: { cage: string; levels: number }
  /** Version 12: the curves this model was made from. Editing the model by hand drops them. */
  loft?: LoftData
  /** Constraints, applied in order after keyframes and drivers (three/constraints.ts). */
  constraints?: ConstraintData[]
  /**
   * Shape keys (morph targets) of a model: other versions of the same mesh
   * (`mesh` is the basis), mixed in by weight (three/shapekeys.ts).
   */
  shapeKeys?: ShapeKeyData[]
  /** Deformed by a rig's bones. */
  skin?: SkinData
  /** What the character tools made it as: hair, beard, brows, garment or skin. They may replace it. */
  made?: string
  /** Version 10: how the object takes part in physics simulations (three/physics.ts). */
  physics?: PhysicsData
  /** Cloth or soft body motion: every vertex on every frame (three/cloth.ts). */
  pointCache?: PointCacheData
  /** Smoke or fire coming off the object, simulated on a GPU grid (three/smoke.ts). */
  smoke?: SmokeData
  /**
   * The point the object turns and scales about, doc pixels from its centre in its own
   * unturned frame (x right, y down, z toward the viewer). Absent means the centre.
   * `position` stays the centre, so moving the pivot never moves the object.
   */
  pivot?: Vec3
}

export type PhysicsKind = 'active' | 'passive' | 'animated'
export type PhysicsShape = 'auto' | 'box' | 'sphere' | 'cylinder' | 'hull' | 'mesh'

/**
 * A node's part in physics. Velocities and positions are doc pixels (x right,
 * y down, z toward the viewer); spins are degrees per second about those axes.
 */
export interface PhysicsData {
  /** active falls and collides; passive stays put and is hit; animated follows its keyframes and pushes others. */
  kind: PhysicsKind
  /** The collision shape. auto: a ball, box or cylinder when the shape is one, else its outer hull (active) or its true surface (passive). */
  shape?: PhysicsShape
  /** Kilograms; without it, density (kg per litre, default 1) times the volume, at 100 px to the metre. */
  mass?: number
  density?: number
  friction?: number
  bounce?: number
  damping?: number
  angularDamping?: number
  velocity?: Vec3
  spin?: Vec3
  /** false: it feels gravity and fields but passes through everything. */
  collide?: boolean
  /** This node is an emitter's template: the simulation throws in copies of it. */
  emit?: EmitData
  /** A copy made by the emitter template `copyOf`. Re-running the simulation makes the copies again. */
  copyOf?: string
}

/** An emitter: copies of a node thrown in over time (doc pixels and axes, seconds, degrees). */
export interface EmitData {
  count: number
  start: number
  end: number
  at: Vec3
  /** Half sizes of the box they leave from. */
  area?: Vec3
  speed?: number
  direction?: Vec3
  spread?: number
  jitter?: number
  spin?: number
  tumble?: boolean
  size?: [number, number]
  seed?: number
  /** Colours handed out to the copies in turn. */
  colors?: string[]
}

export type FieldKind = 'wind' | 'drag' | 'turbulence' | 'vortex' | 'attract'

/** A force field (doc pixels and axes; see three/physics-sim.ts for what strength means per kind). */
export interface FieldData {
  id: string
  kind: FieldKind
  strength: number
  direction?: Vec3
  position?: Vec3
  radius?: number
  coupling?: number
  scale?: number
  seed?: number
}

/** A scene's simulation settings. */
export interface PhysicsSettings {
  /** Pull in doc px/s² (y down). Default 981 straight down: Earth at 100 px to the metre. */
  gravity?: Vec3
  fields?: FieldData[]
  /** Physics steps per frame. Default 4. */
  substeps?: number
  /** Seconds the simulation runs before the bake starts (emitter times count from there). */
  prewarm?: number
  /** Where the bake starts on the timeline and how long it runs, seconds. */
  start?: number
  duration?: number
}

/**
 * A point cache: positions of the drawn model `mesh`'s vertices (its unit
 * frame), frames × vertices × xyz, stored in the data store under `data`.
 * Frame 0 plays at `start` seconds; before it the model rests, after the last
 * frame it holds.
 */
export interface PointCacheData {
  data: string
  mesh: string
  frames: number
  fps: number
  start: number
  vertices: number
  kind?: 'cloth' | 'soft'
}

/**
 * Smoke or fire that comes off an object: the settings of a grid simulation
 * (three/smoke-sim.ts) that runs on the GPU as the timeline plays, from the
 * same start every time, so a frame always looks the same. Distances are
 * canvas pixels, times seconds.
 */
export interface SmokeData {
  preset: string
  /** The box the smoke lives in: centre (scene pixels, y up) and size. Smoke leaves it at the sides and top. */
  domain: { x: number; y: number; z: number; w: number; h: number; d: number }
  /** Cells along the box's longest side. */
  resolution: number
  /** Where on the object it comes from: all of it, or only its top (a wick, a chimney). */
  source?: 'volume' | 'top'
  /** When the simulation starts, and how long the object gives off smoke (the simulation runs to the end of the timeline). */
  start: number
  emit: number
  /** What the object gives off where it is: smoke (0..2), heat (0..2), flame fuel (0..2). */
  density: number
  heat: number
  fuel: number
  /** Upward pull of heat and downward pull of smoke, px/s². */
  buoyancy: number
  weight: number
  /** Curl kept in the flow (0..1), noise stirred in (px/s²) and its size (px). */
  vorticity: number
  turbulence: number
  scale: number
  /** px/s: the air moves this way; and how fast it carries the smoke with it (1/s). */
  wind: [number, number, number]
  drag: number
  /** px/s: the push the object gives what it emits. */
  push: [number, number, number]
  /** How fast smoke thins (1/s), heat cools (1/s) and flames burn up (1/s). */
  fade: number
  cool: number
  burn: number
  /** Smoke and heat a burning flame leaves behind. */
  soot: number
  /** Outward burst from the emitter (explosions), 1/s. */
  expansion: number
  /** How much the emission flickers (0..1). */
  flicker: number
  /** Smoke colour, and how thick it looks (0..4). */
  color: string
  thickness: number
  /** Flame brightness (0 for no glow) and tint. */
  glow: number
  tint: string
  /** Whether the other shown objects block the smoke, and whether the box has a floor. */
  colliders: boolean
  floor: boolean
  substeps: number
  iterations: number
  seed: number
}

export interface ShapeKeyData {
  id: string
  name: string
  /** A mesh with the same points as the basis, in the same unit frame. */
  mesh: string
  /** How much of it is mixed in when nothing animates it: 0 none, 1 all. */
  value: number
}

/** What a constraint does to its owner. */
export type ConstraintKind =
  | 'track_to'
  | 'copy_location'
  | 'copy_rotation'
  | 'copy_scale'
  | 'child_of'
  | 'limit_location'
  | 'limit_rotation'

/** A signed axis: the side of an object that faces a target. */
export type AimAxis = '+x' | '-x' | '+y' | '-y' | '+z' | '-z'

export interface ConstraintData {
  id: string
  kind: ConstraintKind
  /** The object or group it follows (every kind but the limits). */
  target?: string
  /** 0 to 1: how much of the constraint's result is used. Default 1. */
  influence?: number
  /** false turns it off without removing it. */
  on?: boolean
  /** Which axes it acts on (copy and limit kinds). Default all three. */
  axes?: { x: boolean; y: boolean; z: boolean }
  /** Copy kinds: follow the target's change since the constraint was made, keeping the gap, instead of matching it. */
  offset?: boolean
  /** track_to: the side of the owner that faces the target. Default +z, the front toward the viewer. */
  aim?: AimAxis
  /** Limits: lowest and highest value per axis, doc pixels (limit_location) or degrees (limit_rotation, z clockwise). */
  min?: Partial<Vec3>
  max?: Partial<Vec3>
  /** The target's world transform when the constraint was made: position, quaternion, scale. */
  rest?: { p: [number, number, number]; q: [number, number, number, number]; s: [number, number, number] }
}

/** How a paint layer mixes its colour with what is under it. */
export type PaintBlend = 'normal' | 'multiply' | 'screen' | 'overlay' | 'add'
export const PAINT_BLENDS: PaintBlend[] = ['normal', 'multiply', 'screen', 'overlay', 'add']

/**
 * Where a paint layer applies. `painted` is where strokes put it; the others
 * come from the model's shape: `edges` (worn corners), `cavities` (dirt in
 * creases), `occlusion` (shade where little light reaches), `full` everywhere.
 */
export type PaintMaskKind = 'painted' | 'full' | 'edges' | 'cavities' | 'occlusion'
export const PAINT_MASKS: PaintMaskKind[] = ['painted', 'full', 'edges', 'cavities', 'occlusion']

export interface PaintMask {
  kind: PaintMaskKind
  /** Edges, cavities and occlusion: how far the mask reaches, 0 to 1. Default 0.5. */
  amount?: number
  /** 0 a soft falloff to 1 a sharp one. Default 0.5. */
  sharpness?: number
  /** Breaks the mask up with noise, 0 (none) to 1 (little left). */
  noise?: number
  /** Size of the noise: blotches per object width. Default 8. */
  noiseScale?: number
  /** Which noise pattern: change it for a different break-up. Default: fixed per mask kind, so a file always looks the same. */
  seed?: number
  invert?: boolean
}

/**
 * One layer of paint, like a Substance Painter fill or paint layer: the
 * values it puts down, and where. A value left out leaves that channel alone.
 */
export interface PaintLayer {
  id: string
  name: string
  visible?: boolean
  /** 0 to 1. Default 1. */
  opacity?: number
  blend?: PaintBlend
  /** Flat colour. */
  color?: string
  /**
   * Without a flat colour, paint each stroke's own colour. Default: on when
   * the layer sets nothing else (a plain paint layer), off when it only
   * changes roughness, metal or height.
   */
  strokeColors?: boolean
  roughness?: number
  metalness?: number
  /** Raises (above 0) or sinks (below 0) the surface, -1 to 1. */
  height?: number
  /** Painted strokes (three/pictures.ts): colour in RGB, coverage in alpha, laid out over the model's UVs. */
  paint?: string
  mask?: PaintMask
}

export interface PaintData {
  /** Texture size in pixels (square). Default 1024. */
  size?: number
  /** Texture tiles, each `size` px, that the model's UVs are spread over (three/texture-fit.ts): 1, 4, 9 or 16. Default 1. */
  tiles?: number
  /** Bottom to top. */
  layers: PaintLayer[]
}

/**
 * A physical material, like Blender's Principled BSDF. Every field is
 * optional: what is left out comes from the object's finish, so a finish is
 * the preset and these are its overrides.
 */
export interface MaterialData {
  /** 0 mirror-smooth to 1 fully rough. */
  roughness?: number
  /** 0 a dielectric (paint, plastic, glass) to 1 a metal. */
  metalness?: number
  /** A clear lacquer layer on top, 0 to 1, and how rough it is. */
  clearcoat?: number
  clearcoatRoughness?: number
  /** Soft fabric-like glow at grazing angles, 0 to 1, its roughness and colour. */
  sheen?: number
  sheenRoughness?: number
  sheenColor?: string
  /** Light passing through, 0 to 1: glass, water, gems. Real refraction in a path-traced render. */
  transmission?: number
  /** Index of refraction, 1 to 2.33. Glass 1.5, water 1.33, diamond 2.4 (capped). */
  ior?: number
  /** How thick a see-through object counts as, pixels; with attenuation it tints light by depth. */
  thickness?: number
  /** The colour light turns as it travels through, and over what distance (pixels) it reaches that colour. */
  attenuationColor?: string
  attenuationDistance?: number
  /**
   * The object's size (materials.ts glassSize) when `thickness` and
   * `attenuationDistance` were set: they are pixels at that size, and scale
   * with the object from there, so a scaled glass looks the same. Filled in
   * by the app; absent means they never scale.
   */
  sizeRef?: number
  /**
   * Light that goes into the surface, scatters and comes out elsewhere (wax, jade, skin, milk, soap), 0 to 1.
   * Path tracing scatters it for real inside the object; the quick and high-quality views soften the
   * shading and let light glow through from behind.
   */
  subsurface?: number
  /** How far light travels inside before it scatters, pixels (scales with the object, like thickness). */
  subsurfaceRadius?: number
  /** The colour light turns deep inside (skin: red). Default: the object's colour. */
  subsurfaceColor?: string
  /** Rainbow film on the surface (soap bubbles, oil), 0 to 1, and the film's index of refraction. */
  iridescence?: number
  iridescenceIOR?: number
  /** Stretched highlights (brushed metal), 0 to 1, and their direction in degrees. */
  anisotropy?: number
  anisotropyRotation?: number
  /** Strength (0 to 1) and tint of a dielectric's reflections. */
  specular?: number
  specularColor?: string
  /** How the surface was worked: brushed, turned, blasted, cast, hammered, carbon cloth, heat colours, tarnish (three/craft.ts). */
  craft?: CraftData
  /** Soft edges: hard edges catch light as if rounded by this radius, pixels at the object's size now. Path traced pictures only. */
  edge?: number
  /** Procedural textures, applied in order. */
  textures?: TextureLayer[]
  /** Raises the surface for real by the material's relief (three/displace.ts). */
  displacement?: DisplacementData
  /** A node graph (three/nodes.ts) baked to the colour, roughness, metalness and relief; it replaces `textures`. */
  nodes?: NodeGraph
}

export type CraftKind = 'plain' | 'brushed' | 'turned' | 'blasted' | 'cast' | 'hammered' | 'twill' | 'plain-weave' | 'satin-weave' | 'unidirectional' | 'forged'

/** The marks work leaves on a surface, worked out at each point from where it is on the object. */
export interface CraftData {
  kind: CraftKind
  /** The object's own axis lines run along (brushed) or around (turned), and heat colours spread along. */
  axis?: 'x' | 'y' | 'z'
  /** Pixels at the object's size now: spacing of the lines, width of a dent, a thread or a chip. Default: fits the object. */
  size?: number
  /** How strong the marks are, 0 to 1. */
  depth?: number
  /** Turns brushed lines and cloth, degrees. */
  angle?: number
  /** Lays cloth by the model's texture layout: how many pixels one unit of it covers. 0 or none: by the object's sides. */
  uv?: number
  /** Heat colours (straw, purple, blue), 0 to 1: how hot the hot end got. */
  heat?: number
  /** Patina, rust or dirt over the metal, 0 to 1, and its colour. */
  tarnish?: number
  tarnishColor?: string
  /** Fine scratches from use, 0 to 1. */
  scratches?: number
  /** Another number moves every mark: two parts never look the same. */
  seed?: number
}

/** Relief as real shape: the outline changes, and it casts shadows. The height comes from the material's own relief (bump textures, the graph's height or bump, painted height). */
export interface DisplacementData {
  /** Pixels between the lowest and the highest point. */
  amount: number
  /** The height (0 to 1) that stays where the surface was. Default 0.5. */
  mid?: number
  /** Size of the raised faces, pixels on the canvas. Smaller is finer. Default: chosen to suit the view and the computer. */
  detail?: number
  /** Joins the surface along sharp edges and seams so no cracks open. Default true. */
  weld?: boolean
}

export type TextureKind = 'noise' | 'voronoi' | 'wave' | 'brick' | 'checker' | 'scratches'
export type TextureChannel = 'color' | 'roughness' | 'metalness' | 'bump'

/**
 * A procedural texture: a pattern made from numbers, so it never runs out of
 * detail and repeats seamlessly. The pattern is a value from 0 to 1 at each
 * point; the channel says what that value drives.
 */
export interface TextureLayer {
  kind: TextureKind
  /** What it changes. color: blends `colors` over the paint. roughness, metalness: sets them from `low` to `high`. bump: relief. */
  channel: TextureChannel
  /** Repeats across the object. Default 4. */
  scale?: number
  /** Noise: layers of finer detail, 1 to 8. Voronoi: 0 cells, 1 cracks between cells. Default 4 (noise), 0 (voronoi). */
  detail?: number
  /** Colour channel: the ramp the value runs through, as for a gradient. Default the object's colour, darker to lighter. */
  colors?: { at: number; color: string }[]
  /** Scalar channels: the value at the pattern's 0 and 1. */
  low?: number
  high?: number
  /** How much it shows, 0 to 1 (bump: relief height). Default 1 (bump 0.5). */
  strength?: number
  /** Degrees the pattern is turned. */
  angle?: number
  /** Changes the random layout. */
  seed?: number
}

export type ModifierKind = 'boolean' | 'array' | 'mirror' | 'solidify' | 'subdivision' | 'bevel' | 'scatter' | 'nodes'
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
  /** Boolean: the object or group used (a group counts as all its objects). Scatter: the surface the copies sit on. */
  object?: string
  /** Array: how many copies in all, the original included. Scatter: how many copies on the surface. */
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
  /** Array (curve): turn each copy to follow the line; scatter: stand each copy along the surface's normal. Default true. */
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
  /** Scatter: the same random placement every time for the same seed. */
  seed?: number
  /** Scatter: each copy's size, from min to max times the object's. Default [0.7, 1.3]. */
  scale?: [number, number]
  /** Scatter: random turn about the surface's normal, degrees. Default 360. */
  turn?: number
  /** Scatter: only on faces that point up (grass on a hill), or on every face. Default all. */
  facing?: 'all' | 'up'
  /** Nodes: the geometry graph (geo/store.ts) that makes the shape. */
  graph?: string
  /** Nodes: what the graph's inputs are set to on this object; the others have their defaults. */
  inputs?: Record<string, unknown>
  /** Nodes: the object's size the graph works at. A resize after that scales the result. */
  base?: { w: number; h: number; d: number }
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
  /** Constraints on the group as a whole, like an object's. */
  constraints?: ConstraintData[]
  /**
   * Bones make the group a rig (an armature): its objects can be skinned to
   * them (ObjectData.skin) or ride on one (a child_of constraint on the bone).
   */
  bones?: BoneData[]
  /** Draw the bones over the view (they never render). Default on. */
  showBones?: boolean
  /** Version 10: the group takes part in physics as one body. */
  physics?: PhysicsData
  /** The rig is a character whose build and face are set with sliders (three/character-api.ts). */
  character?: CharacterData
  /** Version 12: a door or hood made by the panel cutter. It opens by turning about `axis`, up to `open` radians. */
  hinge?: { axis: 'x' | 'y' | 'z'; open: number }
  /** Made by a build script (three/workshop): what it takes to build it again. */
  build?: BuildData
}

/** A build script and everything it was run with. */
export interface BuildData {
  code: string
  seed: number
  /** The numbers the script lets the user change, as they are now. */
  sizes: { name: string; value: number; min: number; max: number; step: number }[]
  fonts?: Record<string, string>
  /** Pixels per script unit, and the script's point that sits on the group's pivot. */
  scale: number
  origin: [number, number, number]
  /** Radius of its soft edges, script units. */
  edge?: number
  /** The nodes it made, each with a mark of its look (empty for groups), so changes by hand are noticed. */
  made: [string, string][]
}

/** A character's sliders, and what it was before them. Points are doc pixels in the rig's own coordinates. */
export interface CharacterData {
  /** Slider values, -1 to 1; missing ones are 0. */
  build: Record<string, number>
  face: Record<string, number>
  /** The bones with every slider at 0. */
  bones: { id: string; head: Vec3; tail: Vec3 }[]
  /** Where the head is, with every slider at 0 (character-shape.ts HeadPlace), if one was found. */
  head?: { at: Vec3; cm: number; low: number }
  /** The floor it stands on. */
  ground: Vec3
  /** The parts new clothes are measured on: what it wore closest at the trunk, before any were made. */
  body?: string[]
}

/** How a bone is turned, moved and scaled from its rest place. Degrees and doc pixels. */
export interface BonePose {
  /** Turns in the bone's own axes: z turns it in the picture (clockwise), x tips it toward the viewer, y twists it. */
  rotation?: Vec3
  /** A shift in canvas pixels (x right, y down, z toward the viewer), as the rig sits at rest. */
  position?: Vec3
  scale?: number
}

/** Inverse kinematics: the bone's chain reaches its tip for `target` (an object, group or bone). */
export interface BoneIk {
  target: string
  /** How many bones bend, this one included. */
  chain: number
  /** The middle joints bend toward this node. */
  pole?: string
  influence?: number
  on?: boolean
}

export interface BoneData {
  id: string
  name: string
  parent?: string
  /** Rest joints, doc pixels in the rig's own coordinates (like its objects'). */
  head: Vec3
  tail: Vec3
  /** Degrees about the bone. */
  roll?: number
  pose?: BonePose
  ik?: BoneIk
  /** false: a control bone that moves nothing it is not given. */
  deform?: boolean
}

/** An object deformed by a rig's bones. Weights (see three/data-store.ts) belong to its drawn points. */
export interface SkinData {
  rig: string
  /** Bone ids, in the order the weights name them. */
  bones: string[]
  /** Per drawn point: four bone indices, then four weights. */
  weights: string
  /** Drawn points when bound; another count means the weights no longer fit. */
  count: number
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

export type RenderQuality = 'standard' | 'high' | 'path'

/**
 * How rendered light becomes screen colours (Blender calls this the view transform).
 * neutral: Khronos PBR Neutral, true to the colours you pick (the default).
 * agx: AgX, a filmic curve that keeps very bright parts from clipping and holds their colour.
 * agx-contrast: AgX with deeper darks and brighter lights, for dark product pictures.
 * standard: no curve; light above white clips, as in Blender's Standard view.
 */
export type ViewTransform = 'neutral' | 'agx' | 'agx-contrast' | 'standard'

export const VIEW_TRANSFORMS: { id: ViewTransform; label: string }[] = [
  { id: 'neutral', label: 'Neutral' },
  { id: 'agx', label: 'AgX' },
  { id: 'agx-contrast', label: 'AgX, more contrast' },
  { id: 'standard', label: 'Standard' }
]

/**
 * How a 3D layer is rendered. `standard` is one fast pass; `high` adds soft
 * shadows, contact shading and glow; `path` traces real light bounces (glass
 * refracts, metal reflects the scene, light bleeds between parts) and refines
 * on the canvas.
 */
export interface RenderSettings {
  quality: RenderQuality
  /** High quality: passes averaged together, 8 to 256. Path: samples per pixel, 8 to 4096. More is smoother and slower. */
  samples: number
  /** Path: how many times light may bounce, 1 to 16. Default 6. */
  bounces?: number
  /** Path: smooths the remaining grain at the end. Default true. */
  denoise?: boolean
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
  /** Depth of the point the camera looks at, doc pixels toward the viewer. Default 0 (the canvas plane). */
  panZ?: number
}

/** The lens that matches the original fixed 28 degree view. */
export const DEFAULT_LENS = 48

/**
 * A camera object: a saved view the layer can render through. The layer's own `view`
 * stays the default camera, so files without cameras look the same.
 */
export interface CameraData extends ViewState {
  id: string
  name: string
  /** Shot number the timeline's `scene:camera` channel switches to; never reused in a scene. */
  number: number
}

export interface SceneData {
  /** See three/migrate.ts for what each version changed. */
  version: number
  objects: ObjectData[]
  /** Version 3: groups and light objects. Version 4: modifiers and curves on objects. */
  groups?: GroupData[]
  lights?: LightData[]
  lighting: LightingState
  view: ViewState
  /** Camera objects (no version step: absent means none). */
  cameras?: CameraData[]
  /** The camera the layer renders through; absent means the layer's own `view`. */
  activeCamera?: string
  /** Absent in files saved before high-quality rendering existed: those keep the standard render. */
  render?: RenderSettings
  /** Version 6: the imported meshes the objects use, by id (see three/mesh-store.ts). */
  meshes?: Record<string, unknown>
  /** Version 13: the geometry graphs the objects use, by id (see three/geo/store.ts). */
  graphs?: Record<string, unknown>
  /** Version 7: the painted pictures paint layers use, by id (see three/pictures.ts). */
  pictures?: Record<string, string>
  /** Version 9: number arrays (skin weights) by id (see three/data-store.ts). */
  data?: Record<string, string>
  /** Version 10: gravity, force fields and the bake range of physics simulations. */
  physics?: PhysicsSettings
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
  sweep: 'Sweep',
  mesh: 'Model'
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

export const TEXTURE_KINDS: { id: TextureKind; label: string }[] = [
  { id: 'noise', label: 'Noise' },
  { id: 'voronoi', label: 'Voronoi' },
  { id: 'wave', label: 'Wave' },
  { id: 'brick', label: 'Brick' },
  { id: 'checker', label: 'Checker' },
  { id: 'scratches', label: 'Scratches' }
]

export const TEXTURE_CHANNELS: { id: TextureChannel; label: string }[] = [
  { id: 'color', label: 'Colour' },
  { id: 'roughness', label: 'Roughness' },
  { id: 'metalness', label: 'Metal' },
  { id: 'bump', label: 'Bump' }
]

export const RENDER_QUALITIES: { id: RenderQuality; label: string }[] = [
  { id: 'standard', label: 'Standard' },
  { id: 'high', label: 'High' },
  { id: 'path', label: 'Path traced' }
]

/** Samples a path-traced render starts with. */
export const PATH_SAMPLES = 256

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
  sweep: { x: 0, y: 0, z: 0 },
  mesh: { x: 0, y: 0, z: 0 }
}

export const DEFAULT_LIGHTING: LightingState = { preset: 'Studio', direction: 315, intensity: 1, shadows: true }

/** The render a scene gets when its file says nothing about it (files from before high quality existed). */
export const STANDARD_RENDER: RenderSettings = {
  quality: 'standard', samples: 48, contact: 0.85, softness: 7, shadow: 0.9, bloom: 0.7, bloomRadius: 0.55, view: 'neutral', exposure: 0
}

/** The render new 3D layers start with. */
export const DEFAULT_RENDER: RenderSettings = { ...STANDARD_RENDER, quality: 'high' }
