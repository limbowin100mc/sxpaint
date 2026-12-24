// Methods the MCP server sends over the bridge and the renderer executes.
// The MCP server validates arguments with zod; these types describe what the
// renderer receives after validation.

export const BRUSH_KINDS = [
  'round', 'calligraphy', 'calligraphy2', 'airbrush', 'oil', 'crayon', 'marker', 'pencil', 'watercolor', 'hard'
] as const
export type BrushKind = (typeof BRUSH_KINDS)[number]

export const SHAPE_OP_TYPES = [
  'rect', 'ellipse', 'circle', 'line', 'polyline', 'polygon', 'path', 'star', 'regular_polygon',
  'triangle', 'right_triangle', 'diamond', 'pentagon', 'hexagon', 'heart', 'lightning', 'arrow', 'cloud'
] as const
export type ShapeOpType = (typeof SHAPE_OP_TYPES)[number]

export const BLEND_NAMES = [
  'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'color-dodge', 'color-burn',
  'hard-light', 'soft-light', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity', 'erase'
] as const
export type BlendName = (typeof BLEND_NAMES)[number]

export const SHAPES_3D = [
  'cube', 'sphere', 'cylinder', 'cone', 'torus', 'capsule', 'pyramid', 'hemisphere', 'tube', 'gem', 'plane', 'star', 'gear', 'spring',
  'doodle', 'lathe', 'sweep'
] as const

/** Steps of a 3D object's modifier stack, and the ready-made recipes add_modifier sets up. */
export const MODIFIERS_3D = ['boolean', 'array', 'mirror', 'solidify', 'subdivision', 'bevel', 'scatter'] as const
export const MODIFIER_RECIPES_3D = ['coin-edge', 'engrave', 'emboss'] as const

export const FINISHES_3D = [
  'matte', 'gloss', 'soft-plastic', 'clay', 'rubber', 'velvet', 'pearl', 'glass',
  'dull-metal', 'satin-metal', 'polished-metal', 'chrome', 'glow'
] as const

/** How a metal is finished (three/metals.ts); any metal takes any of them. */
export const METAL_FINISHES_3D = [
  'mirror', 'polished', 'satin', 'brushed', 'turned', 'blasted', 'cast', 'hammered', 'anodised', 'heat-tinted', 'lacquered', 'painted',
  'powder-coated', 'worn', 'aged', 'corroded'
] as const

export const PATTERNS_3D = ['stripes', 'dots', 'checker', 'grid', 'zigzag'] as const

export const SURFACES_3D = ['grain', 'brushed', 'hammered', 'fabric', 'ribbed'] as const

export const SECTIONS_3D = ['round', 'ribbon', 'square'] as const

export interface GradientStop {
  offset: number
  color: string
}

export interface GradientSpec {
  type: 'linear' | 'radial'
  x1?: number
  y1?: number
  x2?: number
  y2?: number
  cx?: number
  cy?: number
  r?: number
  r0?: number
  stops: GradientStop[]
}

export type PaintSpec = string | GradientSpec

export interface ShadowSpec {
  color?: string
  blur?: number
  offset_x?: number
  offset_y?: number
}

export interface ShapeOp {
  type: ShapeOpType
  x?: number
  y?: number
  width?: number
  height?: number
  corner_radius?: number
  cx?: number
  cy?: number
  r?: number
  rx?: number
  ry?: number
  inner_r?: number
  spikes?: number
  sides?: number
  x1?: number
  y1?: number
  x2?: number
  y2?: number
  points?: [number, number][]
  smooth?: boolean
  d?: string
  direction?: 'right' | 'left' | 'up' | 'down'
  fill?: PaintSpec
  stroke?: PaintSpec
  stroke_width?: number
  opacity?: number
  rotation?: number
  line_cap?: 'butt' | 'round' | 'square'
  line_join?: 'miter' | 'round' | 'bevel'
  dash?: number[]
  blend?: BlendName
  shadow?: ShadowSpec
}

export interface BrushStrokeSpec {
  points: ([number, number] | [number, number, number])[]
  brush?: BrushKind
  color?: string
  size?: number
  opacity?: number
}

/** Image payload returned by get_canvas_image. */
export interface CanvasImageResult {
  mimeType: 'image/png'
  data: string
  width: number
  height: number
  canvas_width: number
  canvas_height: number
  scale: number
}

/**
 * Every method the app answers over the bridge. The app sends this list when an
 * AI client connects, so an MCP server built from older source can tell which
 * tools it lacks. Keep it in step with the renderer's handlers (a test checks).
 */
export const METHODS = [
  'get_canvas_info', 'new_canvas', 'draw_shapes', 'draw_svg', 'draw_brush_stroke', 'draw_text',
  'fill_area', 'fill_gradient', 'apply_filter', 'remove_background', 'add_layer', 'update_layer',
  'delete_layer', 'merge_down', 'clear_layer', 'transform_image', 'resize_image', 'resize_canvas',
  'crop', 'add_3d_object', 'update_3d_object', 'remove_3d_object', 'set_3d_lighting', 'undo', 'redo',
  'get_canvas_image', 'save_image', 'open_image', 'set_colors', 'animate_layer', 'set_timeline', 'export_animation',
  'export_web_sidebar', 'animate_camera', 'set_layer_effects', 'add_generator_layer', 'update_generator',
  'load_font', 'export_frames', 'duplicate_layer', 'set_3d_render', 'group_3d_objects', 'ungroup_3d', 'add_3d_light', 'update_3d_light', 'set_3d_view', 'add_3d_camera', 'update_3d_camera', 'get_job', 'cancel_job',
  'add_modifier', 'update_modifier', 'remove_modifier', 'add_curve', 'set_material', 'save_material', 'render_3d',
  'import_3d', 'export_3d', 'save_asset', 'place_asset', 'list_assets', 'blender_render', 'blender_process',
  'unwrap_uv', 'paint_3d', 'bake_3d', 'edit_mesh', 'sculpt_3d', 'constrain_3d', 'shape_keys_3d', 'rig_3d', 'clips_3d', 'soundtrack', 'simulate', 'cloth', 'smoke',
  'batch', 'export_web_component', 'check_print', 'game_version_3d', 'character_3d', 'edit_sequence', 'get_sequence',
  'surface_3d', 'cut_panel', 'check_surface', 'power_3d', 'build_3d', 'set_studio', 'render_views', 'check_finish',
  'geometry_nodes', 'explain_geometry', 'list_geometry_nodes'
] as const

/** Keyframable layer properties (Motion). */
export const ANIM_PROPERTIES = [
  'x', 'y', 'scale', 'scale_x', 'scale_y', 'rotation', 'skew_x', 'skew_y', 'opacity', 'blur', 'hue', 'brightness', 'saturation', 'contrast'
] as const

/** Keyframable properties of a 3D object (keyframe.object). */
export const ANIM_OBJECT_PROPERTIES = ['x', 'y', 'z', 'rotation_x', 'rotation_y', 'rotation_z', 'scale', 'opacity'] as const

/** Keyframable lights and camera of a 3D layer. */
export const ANIM_SCENE_PROPERTIES = ['light_direction', 'light_intensity', 'camera_yaw', 'camera_pitch', 'camera_zoom', 'camera'] as const

/** The document camera. */
export const ANIM_CAMERA_PROPERTIES = ['x', 'y', 'zoom', 'rotation'] as const

export const ANIM_LOOPS = [
  'drift', 'wave', 'float', 'sway', 'pulse', 'spin', 'hue', 'flicker', 'shake', 'shimmer', 'turntable', 'oscillate', 'wiggle', 'orbit'
] as const

export const ANIM_PRESETS = [
  'fade-in', 'slide-in-left', 'slide-in-right', 'slide-in-top', 'slide-in-bottom', 'pop-in', 'drop-in', 'rise', 'spin-in',
  'blur-in', 'zoom-in', 'elastic-in', 'flip-in', 'unfold', 'swing-in', 'skew-in', 'stretch-in',
  'fade-out', 'slide-out-left', 'slide-out-right', 'slide-out-top', 'fall', 'pop-out', 'blur-out', 'zoom-out', 'flip-out', 'fold',
  'bounce', 'wiggle', 'heartbeat', 'jello', 'rubber-band', 'tada', 'flash', 'shake-x', 'glow-pulse'
] as const

export const ANIM_EASINGS = [
  'linear', 'ease-in', 'ease-out', 'ease-in-out', 'hold', 'ease-in-back', 'ease-out-back', 'ease-in-out-back',
  'spring-gentle', 'spring-quick', 'spring-bouncy', 'spring-slow', 'ease-in-expo', 'ease-out-expo', 'ease-in-out-expo',
  'ease-out-quart', 'ease-in-out-circ', 'snap', 'elastic-in', 'elastic-out', 'bounce-out', 'bounce-in'
] as const

/** Live layer effects (set_layer_effects). */
export const FX_TYPES = [
  'drop-shadow', 'outer-glow', 'inner-shadow', 'inner-glow', 'long-shadow', 'stroke', 'color-overlay', 'gradient-overlay',
  'shine', 'bloom', 'chromatic', 'glitch', 'noise', 'scanlines', 'pixelate', 'reflection', 'reveal', 'backdrop-blur', 'motion-blur'
] as const

/** Ready-made stacks of effects. */
export const FX_LOOKS = ['neon', 'soft-shadow', 'glass', 'sticker', 'gold', 'chrome', 'glitch', 'retro', 'dreamy', 'hologram', 'embossed'] as const

/** Procedural generator layers. */
export const GENERATOR_TYPES = ['particles', 'mesh-gradient', 'grid', 'rays', 'starfield', 'waves', 'code-rain'] as const

export const PARTICLE_STYLES = [
  'snow', 'rain', 'sparks', 'embers', 'confetti', 'stars', 'bokeh', 'fireflies', 'bubbles', 'dust', 'hearts', 'petals'
] as const

export const MATTE_MODES = ['alpha', 'alpha-inverted', 'luma', 'luma-inverted'] as const
export type Method = (typeof METHODS)[number]

/** How export_web_sidebar moves icons whose layer has no animation of its own. */
export const WEB_ICON_MOTIONS = ['auto', 'wobble', 'spin', 'still'] as const
