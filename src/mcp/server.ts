// sxpaint MCP server. Any MCP client (Claude Code, Claude Desktop, Cursor, …)
// launches this over stdio; it forwards drawing commands to the running
// sxpaint app through its local WebSocket bridge, starting the app if needed.
//
// stdout carries the MCP protocol, so all diagnostics go to stderr.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import WebSocket from 'ws'
import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { BridgeDiscovery } from '../shared/bridge'
import {
  BLEND_NAMES, BRUSH_KINDS, FINISHES_3D, SHAPE_OP_TYPES, SHAPES_3D, type CanvasImageResult
} from '../shared/protocol'

const VERSION = '1.0.0'
const DISCOVERY_PATH = join(homedir(), '.sxpaint', 'bridge.json')
const LAUNCH_TIMEOUT_MS = 25_000
const CALL_TIMEOUT_MS = 125_000

const log = (...args: unknown[]): void => {
  process.stderr.write(`[sxpaint-mcp] ${args.map(String).join(' ')}\n`)
}

// ── Bridge client ──────────────────────────────────────────────────────────

function readDiscovery(): BridgeDiscovery | null {
  try {
    const d = JSON.parse(readFileSync(DISCOVERY_PATH, 'utf8')) as BridgeDiscovery
    return typeof d.port === 'number' && typeof d.token === 'string' ? d : null
  } catch {
    return null
  }
}

/** How to start sxpaint when it isn't running. */
function launchCommand(d: BridgeDiscovery | null): { command: string; args: string[] } | null {
  if (d?.launch?.command && existsSync(d.launch.command)) return d.launch
  // Fallback for a source checkout: out/mcp/server.js → project root.
  const root = resolve(__dirname, '..', '..')
  try {
    const rel = readFileSync(join(root, 'node_modules', 'electron', 'path.txt'), 'utf8').trim()
    const exe = join(root, 'node_modules', 'electron', 'dist', rel)
    if (existsSync(exe)) return { command: exe, args: [root] }
  } catch {
    /* not a source checkout */
  }
  return null
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface PendingCall {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

class BridgeClient {
  private ws: WebSocket | null = null
  private connecting: Promise<WebSocket> | null = null
  private pending = new Map<number, PendingCall>()
  private seq = 0
  clientName = 'AI'

  private open(d: BridgeDiscovery): Promise<WebSocket> {
    return new Promise((resolveOpen, rejectOpen) => {
      const ws = new WebSocket(`ws://127.0.0.1:${d.port}/?token=${encodeURIComponent(d.token)}`, {
        handshakeTimeout: 3000
      })
      const fail = (err: Error): void => {
        ws.removeAllListeners()
        ws.terminate()
        rejectOpen(err)
      }
      ws.once('error', fail)
      ws.once('unexpected-response', (_req, res) => fail(new Error(`bridge answered HTTP ${res.statusCode}`)))
      ws.once('open', () => {
        ws.removeListener('error', fail)
        ws.on('error', (err) => log('bridge error:', err.message))
        ws.on('message', (raw) => this.onMessage(String(raw)))
        ws.on('close', () => {
          if (this.ws === ws) this.ws = null
          for (const [, p] of this.pending) {
            clearTimeout(p.timer)
            p.reject(new Error('sxpaint closed the connection (was the app closed?). Try the call again to reopen it.'))
          }
          this.pending.clear()
        })
        ws.send(JSON.stringify({ type: 'hello', client: this.clientName }))
        resolveOpen(ws)
      })
    })
  }

  private onMessage(raw: string): void {
    let msg: { id?: number; result?: unknown; error?: string; type?: string }
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    if (typeof msg.id !== 'number') return
    const p = this.pending.get(msg.id)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(msg.id)
    if (msg.error) p.reject(new Error(msg.error))
    else p.resolve(msg.result)
  }

  /** Connects to a running sxpaint; with `launch`, starts it if needed. */
  async ensure(launch = true): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return this.ws
    if (this.connecting) {
      // An earlier attempt may not be allowed to launch the app; if it fails, retry with launch.
      try {
        return await this.connecting
      } catch (err) {
        if (!launch) throw err
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) return this.ws
    }
    if (!this.connecting) {
      this.connecting = this.connect(launch).finally(() => {
        this.connecting = null
      })
    }
    return this.connecting
  }

  private async connect(launch: boolean): Promise<WebSocket> {
    const first = readDiscovery()
    if (first) {
      try {
        this.ws = await this.open(first)
        return this.ws
      } catch (err) {
        log('sxpaint is not answering:', (err as Error).message)
      }
    }
    if (!launch) throw new Error('sxpaint is not running.')

    const cmd = launchCommand(first)
    if (!cmd) {
      throw new Error(
        'sxpaint is not running and could not be started automatically. Open the sxpaint app, then try again.'
      )
    }
    log('starting sxpaint:', cmd.command, cmd.args.join(' '))
    const env = { ...process.env }
    // MCP hosts built on Electron set this; it would start sxpaint as plain Node.
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(cmd.command, cmd.args, { detached: true, stdio: 'ignore', env, windowsHide: false })
    child.on('error', (err) => log('launch failed:', err.message))
    child.unref()

    const deadline = Date.now() + LAUNCH_TIMEOUT_MS
    while (Date.now() < deadline) {
      await sleep(400)
      const d = readDiscovery()
      if (!d || (first && d.token === first.token)) continue
      try {
        this.ws = await this.open(d)
        return this.ws
      } catch {
        /* window still loading; keep polling */
      }
    }
    throw new Error(`sxpaint did not start within ${LAUNCH_TIMEOUT_MS / 1000}s. Open it manually, then try again.`)
  }

  async call<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    const ws = await this.ensure(true)
    const id = ++this.seq
    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectCall(new Error(`sxpaint did not answer "${method}" in time.`))
      }, CALL_TIMEOUT_MS)
      this.pending.set(id, { resolve: (v) => resolveCall(v as T), reject: rejectCall, timer })
      ws.send(JSON.stringify({ id, method, params }))
    })
  }

  announce(): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'hello', client: this.clientName }))
  }
}

const bridge = new BridgeClient()

// ── Schemas ────────────────────────────────────────────────────────────────

const Color = z
  .string()
  .describe('Any CSS color: "#1e88e5", "#1e88e580" (with alpha), "rgb(30 136 229)", "hsl(210 80% 50% / 0.6)", "tomato", or "transparent".')

const Stop = z.object({
  offset: z.number().min(0).max(1).describe('Position along the gradient, 0 to 1.'),
  color: Color
})

const Gradient = z
  .object({
    type: z.enum(['linear', 'radial']),
    x1: z.number().optional().describe('Linear start x. Defaults to the shape\'s left edge.'),
    y1: z.number().optional().describe('Linear start y. Defaults to the shape\'s top edge.'),
    x2: z.number().optional().describe('Linear end x. Defaults to x1 (a vertical gradient).'),
    y2: z.number().optional().describe('Linear end y. Defaults to the shape\'s bottom edge.'),
    cx: z.number().optional().describe('Radial center x. Defaults to the shape center.'),
    cy: z.number().optional().describe('Radial center y. Defaults to the shape center.'),
    r: z.number().optional().describe('Radial outer radius. Defaults to half the shape\'s larger side.'),
    r0: z.number().optional().describe('Radial inner radius where the first stop begins. Default 0.'),
    stops: z.array(Stop).min(2).describe('At least two color stops.')
  })
  .describe('A gradient. Coordinates are canvas pixels; omitted ones are derived from the shape\'s bounds.')

const Paint = z.union([Color, Gradient])

const LayerRef = z
  .union([z.string(), z.number()])
  .optional()
  .describe('Layer to draw on: its id, its name, or its index (0 = bottom). Defaults to the active layer. If that layer is locked, hidden or 3D, a new 2D layer is created.')

const Anchor = z.enum([
  'top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'
])

const ShapeOp = z.object({
  type: z.enum(SHAPE_OP_TYPES).describe(
    'rect: x,y,width,height (+corner_radius). ellipse: cx,cy,rx,ry or x,y,width,height. circle: cx,cy,r. ' +
      'line: x1,y1,x2,y2. polyline / polygon: points (+smooth for organic curves). path: d (SVG path data). ' +
      'star: cx,cy,r (+spikes, inner_r). regular_polygon: cx,cy,r,sides. ' +
      'triangle, right_triangle, diamond, pentagon, hexagon, heart, lightning, cloud, arrow (+direction): x,y,width,height.'
  ),
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  corner_radius: z.number().optional().describe('rect only: rounded corner radius in pixels.'),
  cx: z.number().optional(),
  cy: z.number().optional(),
  r: z.number().optional().describe('Radius for circle, star and regular_polygon.'),
  rx: z.number().optional(),
  ry: z.number().optional(),
  inner_r: z.number().optional().describe('star only: inner radius. Default 0.45 × r.'),
  spikes: z.number().int().min(3).max(64).optional().describe('star only: number of points. Default 5.'),
  sides: z.number().int().min(3).max(64).optional().describe('regular_polygon only: number of sides. Default 6.'),
  x1: z.number().optional(),
  y1: z.number().optional(),
  x2: z.number().optional(),
  y2: z.number().optional(),
  points: z.array(z.tuple([z.number(), z.number()])).optional().describe('[[x,y], …] for polyline and polygon.'),
  smooth: z.boolean().optional().describe('polyline/polygon: pass a smooth curve through the points (great for hills, leaves, clouds, hair).'),
  d: z.string().optional().describe('path only: SVG path data, e.g. "M 10 80 C 40 10, 65 10, 95 80 S 150 150, 180 80".'),
  direction: z.enum(['right', 'left', 'up', 'down']).optional().describe('arrow only. Default right.'),
  fill: z.union([Paint, z.literal('none')]).optional().describe('Fill color or gradient. Omit both fill and stroke to fill with the user\'s current color.'),
  stroke: z.union([Paint, z.literal('none')]).optional().describe('Outline color or gradient.'),
  stroke_width: z.number().min(0).optional().describe('Outline width in pixels. Default 2 when stroke is set.'),
  opacity: z.number().min(0).max(1).optional().describe('0 to 1. Default 1.'),
  rotation: z.number().optional().describe('Degrees clockwise around the shape\'s center.'),
  line_cap: z.enum(['butt', 'round', 'square']).optional(),
  line_join: z.enum(['miter', 'round', 'bevel']).optional(),
  dash: z.array(z.number()).optional().describe('Dash pattern, e.g. [12, 6].'),
  blend: z.enum(BLEND_NAMES).optional().describe('Blend mode against what\'s already on the layer. "erase" cuts the shape out.'),
  shadow: z
    .object({
      color: Color.optional(),
      blur: z.number().min(0).optional(),
      offset_x: z.number().optional(),
      offset_y: z.number().optional()
    })
    .optional()
    .describe('Drop shadow, e.g. {"color":"#0006","blur":12,"offset_y":6}.')
})

// ── Server ─────────────────────────────────────────────────────────────────

const INSTRUCTIONS = `sxpaint is a desktop paint app. These tools draw live on the user's open canvas; everything is undoable by the user.

How to draw well:
1. Call get_canvas_info first: it gives the canvas size, layers, available filters and 3D presets. Coordinates are canvas pixels with (0,0) at the top-left.
2. If the user wants a fresh picture, call new_canvas (it is undoable). Otherwise draw on what is there.
3. Work back to front on separate layers (add_layer: "Sky", "Background", "Subject", "Details"), so parts can be adjusted later.
4. For clean illustrations, prefer draw_svg (write one complete SVG with gradients, paths and groups) or draw_shapes (batch many shapes per call). Use draw_brush_stroke for painterly, hand-made texture (oil, watercolor, crayon, pencil), draw_text for lettering, fill_area for bucket fills, apply_filter for finishing (blur, glow, vignette, and so on).
5. Call get_canvas_image to look at your work, then refine. Do this at least once before you finish.
6. Use add_3d_object for real 3D objects (Paint 3D style); they live on a 3D layer and are lit by set_3d_lighting.
7. Only save or open files when the user asks. Never discard unsaved work without the user's agreement.`

const server = new McpServer({ name: 'sxpaint', version: VERSION }, { instructions: INSTRUCTIONS })

type ToolResult = {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]
  isError?: boolean
}

function text(result: unknown): ToolResult {
  return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }] }
}

function failure(err: unknown): ToolResult {
  return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true }
}

function expandPath(p: string): string {
  const home = p.startsWith('~') ? join(homedir(), p.slice(1)) : p
  return isAbsolute(home) ? home : resolve(process.cwd(), home)
}

interface ToolDef {
  title: string
  description: string
  input: Record<string, z.ZodType>
  readOnly?: boolean
  destructive?: boolean
  /** Custom handler; defaults to forwarding the arguments to the same-named bridge method. */
  run?: (args: Record<string, unknown>) => Promise<ToolResult>
}

function tool(name: string, def: ToolDef): void {
  const handler = async (args: Record<string, unknown>): Promise<ToolResult> => {
    try {
      if (def.run) return await def.run(args ?? {})
      return text(await bridge.call(name, args ?? {}))
    } catch (err) {
      return failure(err)
    }
  }
  // The SDK's generic types for zod shapes are deep; the shape is validated at runtime.
  ;(server.registerTool as (n: string, c: object, cb: typeof handler) => void)(
    name,
    {
      title: def.title,
      description: def.description,
      inputSchema: def.input,
      annotations: {
        title: def.title,
        readOnlyHint: def.readOnly ?? false,
        destructiveHint: def.destructive ?? false,
        openWorldHint: false
      }
    },
    handler
  )
}

tool('get_canvas_info', {
  title: 'Get canvas info',
  description:
    'Returns the canvas size, document name, layers (id, name, index, kind, visibility, opacity, blend, locked, active), the user\'s current colors, the selection, available filters with their parameters, brush and shape names, and 3D objects and lighting presets. Call this before drawing.',
  input: {},
  readOnly: true
})

tool('new_canvas', {
  title: 'New canvas',
  description:
    'Replaces the picture with a blank canvas of the given size (1–8192 px). The user can undo it. Use it when the user asks for a new drawing; otherwise draw on the existing canvas.',
  input: {
    width: z.number().int().min(1).max(8192),
    height: z.number().int().min(1).max(8192),
    background: Color.optional().describe('Background color, or "transparent". Default white.'),
    name: z.string().optional().describe('Document name shown in the title bar.')
  }
})

tool('draw_shapes', {
  title: 'Draw shapes',
  description:
    'Draws a batch of vector shapes (rectangles, ellipses, lines, smooth polylines, polygons, SVG paths, stars, hearts, arrows, clouds…) with solid or gradient fills, outlines, rotation, dashes, shadows and blend modes. Shapes are drawn in order, so list them back to front. Batch many shapes in one call; it becomes one undo step.',
  input: {
    shapes: z.array(ShapeOp).min(1).max(500),
    layer: LayerRef,
    label: z.string().optional().describe('Short name for this step in the user\'s history, e.g. "Mountains".')
  }
})

tool('draw_svg', {
  title: 'Draw SVG',
  description:
    'Renders complete SVG markup onto the canvas. This is the best tool for detailed, polished illustrations: write one SVG with <defs> gradients, <path>, <g transform>, opacity and so on, sized in canvas pixels (e.g. viewBox="0 0 <canvas width> <canvas height>"). Scripts, <foreignObject> and external files are ignored; system fonts only.',
  input: {
    svg: z.string().min(10).describe('Full markup starting with <svg …>.'),
    x: z.number().optional().describe('Left edge on the canvas. Default 0.'),
    y: z.number().optional().describe('Top edge on the canvas. Default 0.'),
    width: z.number().positive().optional().describe('Drawn width. Defaults to the SVG\'s own width (or keeps aspect ratio if only height is given).'),
    height: z.number().positive().optional().describe('Drawn height.'),
    opacity: z.number().min(0).max(1).optional(),
    layer: LayerRef,
    label: z.string().optional()
  }
})

tool('draw_brush_stroke', {
  title: 'Draw brush strokes',
  description:
    'Paints freehand strokes with sxpaint\'s real brushes, so they look hand-made: round (soft brush), calligraphy, calligraphy2, airbrush, oil (bristle streaks), crayon (waxy grain), marker (translucent, darkens overlaps), pencil (graphite), watercolor (wet edges) and hard (pixel-crisp). Give a few points per stroke; they are smoothed into a curve. Pressure (third number, 0–1) varies width; without it, strokes taper at both ends.',
  input: {
    strokes: z
      .array(
        z.object({
          points: z.array(z.array(z.number()).min(2).max(3)).min(1).describe('[[x,y], [x,y,pressure], …]'),
          brush: z.enum(BRUSH_KINDS).optional(),
          color: Color.optional(),
          size: z.number().min(0.5).max(500).optional(),
          opacity: z.number().min(0).max(1).optional()
        })
      )
      .min(1)
      .max(400),
    brush: z.enum(BRUSH_KINDS).optional().describe('Default brush for strokes that don\'t set one. Default round.'),
    color: Color.optional().describe('Default color. Defaults to the user\'s current color.'),
    size: z.number().min(0.5).max(500).optional().describe('Default brush diameter in pixels. Default 8.'),
    opacity: z.number().min(0).max(1).optional(),
    smooth: z.boolean().optional().describe('Pass a smooth curve through the points. Default true.'),
    taper: z.boolean().optional().describe('Thin the ends of strokes that have no pressure values. Default true.'),
    layer: LayerRef,
    label: z.string().optional()
  }
})

tool('draw_text', {
  title: 'Draw text',
  description: 'Draws text. (x, y) is the top of the first line; align decides whether x is the left edge, center or right edge. Use \\n for line breaks or max_width to wrap.',
  input: {
    text: z.string().min(1),
    x: z.number(),
    y: z.number(),
    size: z.number().min(1).max(2000).optional().describe('Font size in pixels. Default 48.'),
    font: z.string().optional().describe('Font family, e.g. "Georgia", "Segoe UI", "Impact", "Comic Sans MS", "Consolas". Default Instrument Sans.'),
    color: Paint.optional().describe('Text color or gradient. Defaults to the user\'s current color.'),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    align: z.enum(['left', 'center', 'right']).optional(),
    max_width: z.number().positive().optional().describe('Wrap lines longer than this.'),
    line_height: z.number().positive().optional().describe('Multiple of the font size. Default 1.2.'),
    stroke: Color.optional().describe('Outline color.'),
    stroke_width: z.number().min(0).optional(),
    rotation: z.number().optional().describe('Degrees clockwise around (x, y).'),
    opacity: z.number().min(0).max(1).optional(),
    shadow: z.object({ color: Color.optional(), blur: z.number().optional(), offset_x: z.number().optional(), offset_y: z.number().optional() }).optional(),
    layer: LayerRef
  }
})

tool('fill_area', {
  title: 'Fill area',
  description: 'Paint-bucket fill: floods the region around (x, y) whose color is similar to the pixel there.',
  input: {
    x: z.number(),
    y: z.number(),
    color: Color,
    tolerance: z.number().min(0).max(100).optional().describe('How different a pixel can be and still be filled, 0–100. Default 15.'),
    sample_all_layers: z.boolean().optional().describe('Detect the region from the whole picture instead of just the target layer.'),
    contiguous: z.boolean().optional().describe('Default true. False fills every matching pixel in the image.'),
    layer: LayerRef
  }
})

tool('fill_gradient', {
  title: 'Fill with gradient',
  description: 'Fills a rectangle or ellipse (default: the whole canvas) with a linear or radial gradient. Ideal for skies, water and lighting washes.',
  input: {
    gradient: Gradient,
    x: z.number().optional(),
    y: z.number().optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    shape: z.enum(['rect', 'ellipse']).optional(),
    opacity: z.number().min(0).max(1).optional(),
    blend: z.enum(BLEND_NAMES).optional(),
    layer: LayerRef
  }
})

tool('apply_filter', {
  title: 'Apply filter',
  description: 'Applies an adjustment or effect to the active layer. get_canvas_info lists the filter ids and their parameters (omitted parameters use defaults).',
  input: {
    filter: z.string().describe('Filter id, e.g. "blur", "brightness-contrast", "hue-saturation", "vignette".'),
    params: z.record(z.string(), z.number()).optional()
  }
})

tool('remove_background', {
  title: 'Remove background',
  description: 'Makes the background of the active layer transparent by removing colors connected to the image edges. Works best on plain or simple backgrounds.',
  input: {
    tolerance: z.number().min(0).max(100).optional().describe('Default 20.'),
    feather: z.number().min(0).max(50).optional().describe('Edge softness in pixels. Default 1.')
  }
})

tool('add_layer', {
  title: 'Add layer',
  description: 'Adds a transparent 2D layer above the active layer and makes it active.',
  input: {
    name: z.string().optional(),
    opacity: z.number().min(0).max(1).optional(),
    blend: z.enum(BLEND_NAMES).optional()
  }
})

tool('update_layer', {
  title: 'Update layer',
  description: 'Renames, shows or hides, sets opacity or blend mode, locks, selects (makes active) or reorders a layer.',
  input: {
    layer: z.union([z.string(), z.number()]).describe('Layer id, name, or index (0 = bottom).'),
    name: z.string().optional(),
    visible: z.boolean().optional(),
    opacity: z.number().min(0).max(1).optional(),
    blend: z.enum(BLEND_NAMES).optional(),
    locked: z.boolean().optional(),
    select: z.boolean().optional().describe('Make this the active layer.'),
    move_to: z.number().int().min(0).optional().describe('New index (0 = bottom).')
  }
})

tool('delete_layer', {
  title: 'Delete layer',
  description: 'Deletes a layer (default: the active one). The user can undo it.',
  input: { layer: LayerRef },
  destructive: true
})

tool('merge_down', {
  title: 'Merge layer down',
  description: 'Merges a layer (default: the active one) into the layer below it.',
  input: { layer: LayerRef }
})

tool('clear_layer', {
  title: 'Clear layer',
  description: 'Erases a layer to transparent, or fills it with a color.',
  input: { layer: LayerRef, color: Color.optional() },
  destructive: true
})

tool('transform_image', {
  title: 'Rotate or flip image',
  description: 'Rotates or flips the whole image (all layers).',
  input: { operation: z.enum(['rotate_cw', 'rotate_ccw', 'rotate_180', 'flip_horizontal', 'flip_vertical']) }
})

tool('resize_image', {
  title: 'Resize image',
  description: 'Scales the whole image (all layers), optionally skewing it. Give width/height in pixels, or scale_percent.',
  input: {
    width: z.number().int().min(1).max(16384).optional(),
    height: z.number().int().min(1).max(16384).optional(),
    scale_percent: z.number().min(1).max(1000).optional(),
    keep_aspect: z.boolean().optional().describe('Default true when only one of width/height is given.'),
    skew_x: z.number().min(-89).max(89).optional().describe('Horizontal skew in degrees.'),
    skew_y: z.number().min(-89).max(89).optional().describe('Vertical skew in degrees.')
  }
})

tool('resize_canvas', {
  title: 'Resize canvas',
  description: 'Changes the canvas size without scaling the picture: adds or trims space around it. anchor says where the existing picture stays.',
  input: {
    width: z.number().int().min(1).max(16384),
    height: z.number().int().min(1).max(16384),
    anchor: Anchor.optional().describe('Default top-left.'),
    background: Color.optional().describe('Color for new space on the bottom layer. Default transparent.')
  }
})

tool('crop', {
  title: 'Crop',
  description: 'Crops the canvas to a rectangle.',
  input: { x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() },
  destructive: true
})

const Object3D = {
  shape: z.enum(SHAPES_3D).describe('"doodle" extrudes the outline given in points into a 3D object.'),
  x: z.number().describe('Center x on the canvas, in pixels.'),
  y: z.number().describe('Center y on the canvas, in pixels.'),
  z: z.number().optional().describe('Depth toward the viewer in pixels. Default 0.'),
  size: z.number().positive().optional().describe('Overall size in pixels. Default 200.'),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  depth: z.number().positive().optional(),
  rotation: z
    .object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() })
    .optional()
    .describe('Degrees around each axis. A slight x/y tilt (e.g. {"x":-20,"y":30}) shows the 3D form.'),
  color: Color.optional(),
  finish: z.enum(FINISHES_3D).optional(),
  points: z.array(z.object({ x: z.number(), y: z.number() })).optional().describe('doodle only: closed outline in canvas pixels.'),
  edge: z.enum(['sharp', 'soft']).optional().describe('doodle only: sharp is a crisp extrusion, soft is puffy.')
}

tool('add_3d_object', {
  title: 'Add 3D object',
  description: 'Adds a lit, shaded 3D object (cube, sphere, cylinder, cone, torus, capsule, pyramid, hemisphere, tube, gem or an extruded doodle) on a 3D layer. Returns its id for update_3d_object.',
  input: Object3D
})

tool('update_3d_object', {
  title: 'Update 3D object',
  description: 'Moves, rotates, resizes or recolors a 3D object.',
  input: {
    id: z.string(),
    ...Object.fromEntries(Object.entries(Object3D).map(([k, v]) => [k, (v as z.ZodType).optional()]))
  }
})

tool('remove_3d_object', {
  title: 'Remove 3D object',
  description: 'Deletes a 3D object.',
  input: { id: z.string() },
  destructive: true
})

tool('set_3d_lighting', {
  title: 'Set 3D lighting',
  description: 'Changes the lighting of 3D layers. get_canvas_info lists the presets.',
  input: {
    preset: z.string(),
    direction: z.number().optional().describe('Light direction in degrees around the scene (0 = from the top-left).'),
    intensity: z.number().min(0).max(3).optional()
  }
})

tool('undo', {
  title: 'Undo',
  description: 'Undoes the last steps (the user\'s or yours).',
  input: { steps: z.number().int().min(1).max(50).optional() }
})

tool('redo', {
  title: 'Redo',
  description: 'Redoes undone steps.',
  input: { steps: z.number().int().min(1).max(50).optional() }
})

tool('set_colors', {
  title: 'Set colors',
  description: 'Sets the user\'s primary and/or secondary paint colors in the app.',
  input: { primary: Color.optional(), secondary: Color.optional() }
})

tool('get_canvas_image', {
  title: 'Look at the canvas',
  description: 'Returns a PNG of the current picture (or one layer) so you can see your work. Transparent areas are shown as a light checkerboard unless you choose otherwise.',
  input: {
    max_size: z.number().int().min(64).max(2048).optional().describe('Longest side of the preview in pixels. Default 1024.'),
    layer: LayerRef.describe('Only show this layer.'),
    background: z.enum(['checker', 'white', 'transparent']).optional()
  },
  readOnly: true,
  run: async (args) => {
    const r = await bridge.call<CanvasImageResult>('get_canvas_image', args)
    const note =
      r.scale === 1
        ? `Canvas is ${r.canvas_width}x${r.canvas_height} px, shown at full size.`
        : `Canvas is ${r.canvas_width}x${r.canvas_height} px; this preview is ${r.width}x${r.height} px (scale ${r.scale}). Divide preview coordinates by ${r.scale} to get canvas coordinates.`
    return { content: [{ type: 'image', data: r.data, mimeType: r.mimeType }, { type: 'text', text: note }] }
  }
})

tool('save_image', {
  title: 'Save image',
  description: 'Saves the picture to a file. The extension picks the format: .png, .jpg, .webp, .bmp, or .sxp (sxpaint project that keeps layers and 3D). Relative paths are resolved from the current working directory. Only save when the user asks.',
  input: { path: z.string().min(1) },
  run: async (args) => text(await bridge.call('save_image', { ...args, path: expandPath(String(args.path)) }))
})

tool('open_image', {
  title: 'Open image',
  description: 'Opens an image file (png, jpg, webp, bmp, gif, svg, or .sxp). With as_layer it is added as a new layer instead of replacing the picture. Opening replaces the current picture, so if it has unsaved changes the call fails unless discard_unsaved is true; only set that when the user agreed.',
  input: {
    path: z.string().min(1),
    as_layer: z.boolean().optional(),
    x: z.number().optional().describe('as_layer only: left edge. Default 0.'),
    y: z.number().optional().describe('as_layer only: top edge. Default 0.'),
    width: z.number().positive().optional().describe('as_layer only: scale to this width.'),
    height: z.number().positive().optional().describe('as_layer only: scale to this height.'),
    discard_unsaved: z.boolean().optional()
  },
  run: async (args) => text(await bridge.call('open_image', { ...args, path: expandPath(String(args.path)) }))
})

// ── Start ──────────────────────────────────────────────────────────────────

function prettyClientName(raw: string | undefined): string {
  if (!raw) return 'AI'
  const n = raw.toLowerCase()
  if (n.includes('claude') && n.includes('code')) return 'Claude Code'
  if (n.includes('claude')) return 'Claude'
  if (n.includes('cursor')) return 'Cursor'
  return raw
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ')
    .slice(0, 40)
}

server.server.oninitialized = () => {
  bridge.clientName = prettyClientName(server.server.getClientVersion()?.name)
  bridge.announce()
  // Connect early so the app shows the AI as connected; don't launch it yet.
  bridge.ensure(false).catch(() => {
    /* not running; it will be started on the first drawing call */
  })
}

// The open bridge socket would keep the process alive after the client leaves.
server.server.onclose = () => process.exit(0)
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))

async function main(): Promise<void> {
  const transport = new StdioServerTransport()
  await server.connect(transport)
  log(`ready (bridge file: ${DISCOVERY_PATH}, server dir: ${dirname(__filename)})`)
}

main().catch((err) => {
  log('fatal:', err instanceof Error ? err.stack ?? err.message : String(err))
  process.exit(1)
})
