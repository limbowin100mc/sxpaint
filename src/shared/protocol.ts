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
  'cube', 'sphere', 'cylinder', 'cone', 'torus', 'capsule', 'pyramid', 'hemisphere', 'tube', 'gem', 'doodle'
] as const

export const FINISHES_3D = ['matte', 'gloss', 'dull-metal', 'polished-metal'] as const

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

export const METHODS = [
  'get_canvas_info', 'new_canvas', 'draw_shapes', 'draw_svg', 'draw_brush_stroke', 'draw_text',
  'fill_area', 'fill_gradient', 'apply_filter', 'remove_background', 'add_layer', 'update_layer',
  'delete_layer', 'merge_down', 'clear_layer', 'transform_image', 'resize_image', 'resize_canvas',
  'crop', 'add_3d_object', 'update_3d_object', 'remove_3d_object', 'set_3d_lighting', 'undo', 'redo',
  'get_canvas_image', 'save_image', 'open_image', 'set_colors'
] as const
export type Method = (typeof METHODS)[number]
