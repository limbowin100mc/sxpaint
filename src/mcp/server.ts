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
import type { BridgeDiscovery, BridgeWelcome } from '../shared/bridge'
import {
  ANIM_CAMERA_PROPERTIES, ANIM_EASINGS, ANIM_LOOPS, ANIM_OBJECT_PROPERTIES, ANIM_PRESETS, ANIM_PROPERTIES, ANIM_SCENE_PROPERTIES,
  BLEND_NAMES, BRUSH_KINDS, FINISHES_3D, FX_LOOKS, FX_TYPES, GENERATOR_TYPES, MATTE_MODES, PARTICLE_STYLES, SHAPE_OP_TYPES,
  MODIFIER_RECIPES_3D, MODIFIERS_3D, PATTERNS_3D, SECTIONS_3D, SHAPES_3D, SURFACES_3D, WEB_ICON_MOTIONS, type CanvasImageResult
} from '../shared/protocol'

declare const __SXPAINT_VERSION__: string | undefined
/** Set from package.json when the server is bundled (scripts/build-mcp.mjs). */
const VERSION = typeof __SXPAINT_VERSION__ === 'string' ? __SXPAINT_VERSION__ : '0.0.0'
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
  /** The app's answer to our hello on the current connection. */
  welcome: BridgeWelcome | null = null
  private welcomeWaiters: (() => void)[] = []
  /** Whether the version warning was already shown on this connection. */
  warned = false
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
          if (this.ws === ws) {
            this.ws = null
            this.welcome = null
          }
          for (const [, p] of this.pending) {
            clearTimeout(p.timer)
            p.reject(new Error('sxpaint closed the connection (was the app closed?). Try the call again to reopen it.'))
          }
          this.pending.clear()
        })
        this.welcome = null
        this.warned = false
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
    if (msg.type === 'welcome') {
      this.welcome = msg as unknown as BridgeWelcome
      const report = versionReport(this.welcome)
      if (report.warning) log(report.warning)
      for (const w of this.welcomeWaiters.splice(0)) w()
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

  /** The app's welcome, waiting briefly for it after connecting. */
  async getWelcome(timeoutMs = 1500): Promise<BridgeWelcome | null> {
    await this.ensure(true)
    if (this.welcome) return this.welcome
    await new Promise<void>((done) => {
      const timer = setTimeout(done, timeoutMs)
      this.welcomeWaiters.push(() => {
        clearTimeout(timer)
        done()
      })
    })
    return this.welcome
  }

  announce(): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'hello', client: this.clientName }))
  }
}

const bridge = new BridgeClient()

// ── Version check ──────────────────────────────────────────────────────────

/** Tools this server registers that forward to the app (filled in by tool()). */
const bridgeTools: string[] = []

interface VersionReport {
  server_version: string
  app_version: string | null
  /** False when the app and this server disagree on the tools they offer. */
  in_step: boolean
  /** Tools the app answers but this server doesn't offer: the server is older than the app. */
  tools_missing_here: string[]
  /** Tools this server offers but the app doesn't answer: the app is older than the server. */
  tools_missing_in_app: string[]
  warning?: string
}

function versionReport(welcome: BridgeWelcome | null): VersionReport {
  const report: VersionReport = {
    server_version: VERSION,
    app_version: welcome?.version ?? null,
    in_step: true,
    tools_missing_here: [],
    tools_missing_in_app: []
  }
  if (!welcome) return report
  if (!Array.isArray(welcome.methods)) {
    // Apps built before this check don't list their methods.
    report.in_step = false
    report.warning =
      `The sxpaint app (version ${welcome.version}) is older than this MCP server and can't say which tools it supports. ` +
      'Newer tools may fail with "Unknown method". Restart sxpaint after updating it.'
    return report
  }
  const app = new Set(welcome.methods)
  const here = new Set(bridgeTools)
  report.tools_missing_here = welcome.methods.filter((m) => !here.has(m)).sort()
  report.tools_missing_in_app = bridgeTools.filter((m) => !app.has(m)).sort()
  const notes: string[] = []
  if (report.tools_missing_here.length) {
    notes.push(
      `This sxpaint MCP server is older than the running app: the app also offers ${report.tools_missing_here.join(', ')}, which this server doesn't list. ` +
        'Reconnect or restart the MCP server in the AI client; if they are still missing, rebuild it (npm run build:mcp) or point the client at the current out/mcp/server.js.'
    )
  }
  if (report.tools_missing_in_app.length) {
    notes.push(
      `The running sxpaint app is older than this MCP server: ${report.tools_missing_in_app.join(', ')} won't work until the app is updated and restarted.`
    )
  }
  if (notes.length) {
    report.in_step = false
    report.warning = notes.join(' ')
  }
  return report
}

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
6. Use add_3d_object for real 3D objects; they live on a 3D layer and are lit by set_3d_lighting. New 3D layers render in high quality (soft shadows, contact shading, glow); set_3d_render tunes it. See "3D like a product render" below.
7. Only save or open files when the user asks. Never discard unsaved work without the user's agreement.
8. To animate (moving backgrounds, motion graphics), use animate_layer: loops for seamless ambient motion, keyframes or presets for choreographed motion. Give each moving element its own layer. Check motion with get_canvas_image { times: [...] } (a contact sheet), show the user with set_timeline { play: true }, and only call export_animation or export_frames when asked.
9. To make a sidebar for a website, give each link's icon its own layer, then call export_web_sidebar. A 3D layer per icon works best: add_3d_object adds to the active layer when it is 3D, so select a 2D layer first (update_layer { select: true }) to start a new 3D layer, and name each layer after its link with update_layer. Lay the icons out in a column in the order the links should appear.

3D like a product render:
- Build each object from several parts on one 3D layer. Soften every hard edge: round on cubes, cylinders, cones, tubes and lathes, and bevel on doodles. Sharp edges are what makes a model look technical.
- Shapes beyond the primitives: a lathe turns a profile around the vertical axis (cups, vases, bowls, bottles, coins with rims, chess pieces; run the profile up the outside and back down the inside for a real hollow). A sweep carries a cross-section along a path (ribbons and bows, handles, tubes, wires, horns with taper, neon lines with glow). A doodle extrudes any outline (logos, stars, card and banner plates; holes make frames and slots).
- Finishes: soft-plastic and clay give the friendly toy look; gloss, rubber, velvet, pearl and glass for variety; dull-metal and satin-metal for clean metal, polished-metal and chrome for mirror trims. glow makes a part give off light, pattern prints stripes or dots, surface adds fine relief, gradient blends colors, opacity makes it see-through.
- Light with the soft studio presets (Softbox, Product, Candy, Golden, Moon, Stage): they add a rim light and clean reflections. Pose objects with a slight tilt and turn so three faces show, and let parts overlap and touch so contact shading can ground them.
- deform bends, twists or tapers a finished shape. Keep saturated, limited palettes: two or three colors per object.

Motion design like a professional:
- Choreograph, don't just move: overlap timings, stagger groups (animate_layer { layers, stagger }), use expressive easings (ease-out-expo for entrances, ease-in-expo for exits, spring-bouncy and elastic-out for playful pops, hold for cuts), and let things settle.
- Kinetic type: draw_text { split: "letters" | "words" } then animate the returned layers with stagger and presets (rise, blur-in, elastic-in, skew-in, flip-in) or keyframes on y, scale_y, skew_x, blur, opacity.
- 3D: keyframe objects (keyframes with object: x, y, z, rotation_x/y/z, scale, opacity) and the layer's light_direction, camera_yaw, camera_pitch, camera_zoom for real turntables, flythroughs and light sweeps. Paths (path with object) fly objects along curves.
- Depth: set parallax on layers (far 0.2-0.5, near 1.5-2, titles 0) and animate_camera for push-ins and pans. Use pivot for hinges and swings, path with orient for vehicles and characters.
- Finish with live effects (set_layer_effects): glows, shine sweeps, bloom, glitch bursts, motion-blur on fast movers, reveal wipes keyed on progress, and add_generator_layer for particles, mesh gradients, retro grids, starfields.

UI and UX design:
- load_font a real family first (Inter, Space Grotesk, Sora, Outfit, Poppins), then lay out on an 8 px grid with a clear type scale, generous spacing and one accent color.
- Build each component on its own layer (background, cards, buttons, text) with draw_svg (rounded rects, gradients, icons) and draw_text (weight, letter_spacing).
- Depth comes from set_layer_effects: soft-shadow and glass looks, backdrop-blur for glassmorphism over a mesh-gradient generator, inner-glow and stroke for crisp edges, embossed for neumorphism, clip for fills inside shapes.
- Then bring it alive: micro-interactions (hover lifts with scale 1.03 and shadow, button shine, toggles with spring easing, loaders with oscillate or reveal clock), staged entrances with stagger.`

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
  /** Answered by this server itself, not by the app. */
  local?: boolean
}

function tool(name: string, def: ToolDef): void {
  if (!def.local) bridgeTools.push(name)
  const handler = async (args: Record<string, unknown>): Promise<ToolResult> => {
    let result: ToolResult
    try {
      result = def.run ? await def.run(args ?? {}) : text(await bridge.call(name, args ?? {}))
    } catch (err) {
      result = failure(err)
    }
    // Say once per connection when the server and the app are out of step.
    if (!bridge.warned && bridge.welcome) {
      bridge.warned = true
      const { warning } = versionReport(bridge.welcome)
      if (warning && !def.local) result.content.push({ type: 'text', text: `Note: ${warning}` })
    }
    return result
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

tool('get_version', {
  title: 'Get version',
  description:
    'Reports the versions of this MCP server and the running sxpaint app, and whether they offer the same tools. ' +
    'If tools_missing_here is not empty, this server is older than the app: reconnect or rebuild it to get those tools.',
  input: {},
  readOnly: true,
  local: true,
  run: async () => text(versionReport(await bridge.getWelcome()))
})

tool('get_canvas_info', {
  title: 'Get canvas info',
  description:
    'Returns the canvas size, document name, layers (id, name, index, kind, visibility, opacity, blend, locked, active), the user\'s current colors, the selection, available filters with their parameters, brush and shape names, and 3D objects and lighting presets. Call this before drawing. ' +
    '3D objects come with their settings, an unrotated box, and point counts in place of outlines, profiles and paths; geometry_3d: true returns the points too.',
  input: {
    geometry_3d: z.boolean().optional().describe('Include every outline, hole, profile and path point of 3D objects. Default false: only their counts.')
  },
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
    'Renders complete SVG markup onto the canvas. This is the best tool for detailed, polished illustrations and UI designs (cards, buttons, dashboards, icons): write one SVG with <defs> gradients, filters (feGaussianBlur, feDropShadow), <path>, <rect rx>, <g transform>, opacity and so on, sized in canvas pixels (e.g. viewBox="0 0 <canvas width> <canvas height>"). Text can use system fonts, the app\'s own (Instrument Sans Variable, Bricolage Grotesque Variable) and any font loaded with load_font; they are embedded automatically. Scripts, <foreignObject> and external files are ignored.',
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
  description:
    'Draws text. (x, y) is the top of the first line; align decides whether x is the left edge, center or right edge. Use \\n for line breaks or max_width to wrap. ' +
    'With split, every letter, word or line goes on its own new layer (laid out exactly as the whole text), ready for kinetic typography: animate them with animate_layer { layers, stagger }.',
  input: {
    text: z.string().min(1),
    x: z.number(),
    y: z.number(),
    size: z.number().min(1).max(2000).optional().describe('Font size in pixels. Default 48.'),
    font: z.string().optional().describe('Font family, e.g. "Segoe UI", "Georgia", "Impact", "Consolas", or a font loaded with load_font ("Inter", "Space Grotesk"…). Default Instrument Sans.'),
    weight: z.number().int().min(100).max(900).optional().describe('Font weight, 100 to 900 (overrides bold). Variable and loaded fonts support every step.'),
    letter_spacing: z.number().min(-50).max(200).optional().describe('Extra space between letters in pixels (tracking). UI labels often use 0.5 to 2; big display text -1 to -3.'),
    color: Paint.optional().describe('Text color or gradient. Defaults to the user\'s current color.'),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    split: z.enum(['letters', 'words', 'lines']).optional().describe('Put each letter, word or line on its own new layer. Returns their ids. The layer option is ignored.'),
    name: z.string().optional().describe('split only: base name of the new layers.'),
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
    clip: z.boolean().optional().describe('Clipping mask: show this layer only where the layer below has pixels (texture inside text, light inside a button).'),
    select: z.boolean().optional().describe('Make this the active layer.'),
    move_to: z.number().int().min(0).optional().describe('New index (0 = bottom).')
  }
})

tool('duplicate_layer', {
  title: 'Duplicate layer',
  description: 'Copies a layer (default: the active one) with its effects, animation and 3D objects, places the copy above it and selects it. Use it for echoes, trails and repeated elements.',
  input: { layer: LayerRef, name: z.string().optional() }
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
  shape: z.enum(SHAPES_3D).describe('"doodle" extrudes the outline in points; "lathe" turns profile around the vertical axis; "sweep" carries a cross-section along path.'),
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
  holes: z
    .array(z.array(z.object({ x: z.number(), y: z.number() })).min(3))
    .max(32)
    .optional()
    .describe('doodle only: outlines cut out of the shape, in canvas pixels (the counter of an O, the eyes of a mask).'),
  exact: z
    .boolean()
    .optional()
    .describe('doodle only: keep the outline exactly as given. Without it the outline is smoothed like a hand drawing, which rounds corners. Use true for logos and lettering.'),
  edge: z.enum(['sharp', 'soft']).optional().describe('doodle only: sharp is a crisp extrusion, soft is puffy.'),
  gradient: z
    .object({
      kind: z.enum(['linear', 'radial']).optional().describe('Default linear.'),
      stops: z
        .array(z.union([Color, z.object({ at: z.number().min(0).max(1).optional(), color: Color })]))
        .min(2)
        .max(12)
        .describe('Colors along the gradient. A plain color is spaced evenly; { at, color } places it (0 to 1).'),
      angle: z.number().optional().describe('linear: direction in degrees. 0 runs left to right, 90 (default) top to bottom.'),
      cx: z.number().optional().describe('radial: center across the object, 0 (left) to 1 (right). Default 0.5.'),
      cy: z.number().optional().describe('radial: center down the object, 0 (top) to 1 (bottom). Default 0.5.'),
      r: z.number().positive().optional().describe('radial: radius as a fraction of the object\'s width. Default 0.75.')
    })
    .optional()
    .describe('Colors blended across the front of the object in place of color. It lies flat on a doodle; other shapes wrap it around.'),
  round: z.number().min(0).optional().describe('Corner radius in pixels. Rounds the edges of a cube, cylinder, cone, tube, hemisphere or lathe, and the corners of a doodle outline. Soft edges read as friendly and solid.'),
  bevel: z.number().min(0).optional().describe('doodle only: size of the rounded (soft) or chamfered (sharp) edge in pixels, cut inside the outline so the silhouette is exactly the outline. With it, depth is the true thickness. Without it the doodle gets an automatic edge that spreads outward.'),
  profile: z
    .array(z.object({ x: z.number(), y: z.number() }))
    .min(2)
    .max(400)
    .optional()
    .describe('lathe only: the outline turned around the vertical axis. x is the radius, y the height above the base, in pixels. Start at the bottom outside; end on the axis (x 0) to close the top, or come back down the inside for a hollow.'),
  path: z
    .array(z.object({ x: z.number(), y: z.number(), z: z.number().optional() }))
    .min(2)
    .max(400)
    .optional()
    .describe('sweep only: the centre line, in pixels measured from (x, y, z), with z toward the viewer. For canvas coordinates set x and y to 0. Rotation turns the sweep around (x, y, z).'),
  smooth: z.boolean().optional().describe('lathe and sweep: run a smooth curve through the points. Default true for a sweep, false for a lathe.'),
  section: z.enum(SECTIONS_3D).optional().describe('sweep only: cross-section. round is a tube, ribbon a flat band with rounded edges, square a bar. Default round.'),
  stroke: z.number().positive().optional().describe('sweep only: width of the cross-section in pixels (the diameter of a round one). Default 24.'),
  thickness: z.number().positive().optional().describe('sweep only: thickness of a ribbon or square cross-section in pixels.'),
  closed: z.boolean().optional().describe('sweep only: join the end back to the start (rings, loops).'),
  taper: z.number().min(0).max(1).optional().describe('sweep only: size of the far end relative to the start (0 a point, 1 unchanged). Horns, tails, tendrils.'),
  roll: z.number().optional().describe('sweep only: degrees the cross-section is turned around the path. A ribbon shows its edge by default; 90 lays it flat toward the viewer.'),
  twist: z.number().optional().describe('sweep only: degrees the cross-section turns from start to end.'),
  deform: z
    .object({
      bend: z.number().optional().describe('Degrees the shape curls over its height. 360 closes a strip into a ring.'),
      axis: z.enum(['x', 'z']).optional().describe('Which way it curls: x toward its right (default), z toward the viewer.'),
      twist: z.number().optional().describe('Degrees the top is turned against the bottom.'),
      taper: z.number().min(0).optional().describe('Width of the top relative to the bottom: 1 unchanged, 0 a point, 2 flared.')
    })
    .optional()
    .describe('Bends, twists or tapers the finished shape along its height.'),
  glow: z.number().min(0).max(40).optional().describe('Light the surface gives off. 1 is fully lit; above 1 it blooms into a halo in a high-quality render (neon, lamps, magic).'),
  opacity: z.number().min(0).max(1).optional().describe('Below 1 the object is see-through.'),
  pattern: z
    .object({
      kind: z.enum(PATTERNS_3D),
      color: Color.describe('The second color; the first is the object color.'),
      scale: z.number().positive().optional().describe('Repeats across the object. Default 6.'),
      angle: z.number().optional().describe('Degrees. Default 0.'),
      ratio: z.number().min(0).max(1).optional().describe('Share taken by the second color. Default 0.5.')
    })
    .optional()
    .describe('A repeating two-color print on the surface (wrapping paper, candy stripes).'),
  surface: z
    .object({
      kind: z.enum(SURFACES_3D),
      strength: z.number().min(0).max(1).optional().describe('Default 0.5.'),
      scale: z.number().positive().optional().describe('Repeats across the object.')
    })
    .optional()
    .describe('Fine relief that catches the light without changing the outline: grain, brushed, hammered, fabric, ribbed.'),
  visible: z
    .boolean()
    .optional()
    .describe('false hides the object without deleting it: it isn\'t drawn, casts no shadow and isn\'t exported. true shows it again. Default true.'),
  parent: z
    .string()
    .nullable()
    .optional()
    .describe('A group id from group_3d_objects. The object then moves, turns and scales with the group, and x, y, z are in the group\'s own coordinates, which match the canvas while the group is at rest. In update_3d_object, null takes it out of its group; changing the group keeps it where it is on screen.'),
  locked: z.boolean().optional().describe('true: the user can\'t pick or drag it on the canvas (you still can).'),
  name: z.string().max(80).optional().describe('Shown in the outliner.')
}

const GeometryFlag = z
  .boolean()
  .optional()
  .describe('Return the cleaned outline, hole, profile and path points in the answer. Default false: only their counts, which keeps answers short.')

const Art3D = {
  text: z.string().max(400).optional().describe('3D lettering in place of shape: the text (\\n for new lines, centred), its outlines extruded. size is the width or height of the whole block, whichever is larger.'),
  font: z
    .string()
    .optional()
    .describe('text: a Google Fonts family ("Poppins", "Bebas Neue"), downloaded once, or the path of a .ttf, .otf or .woff file. Default: a heavy system sans.'),
  weight: z.number().int().min(100).max(900).optional().describe('text: font weight for a Google font. Default 700.'),
  italic: z.boolean().optional(),
  spacing: z.number().min(-0.5).max(2).optional().describe('text: letter spacing, as a share of the font size. Default 0.'),
  line_height: z.number().min(0.5).max(4).optional().describe('text: line height, as a share of the font size. Default 1.15.'),
  svg: z
    .string()
    .optional()
    .describe('3D from SVG in place of shape: SVG markup, or the path of an .svg file. Every filled shape becomes an extruded part with its own fill colour (unless color is given), holes kept. Strokes are left out. Fitted to size and centred on x, y.'),
  image: z
    .string()
    .optional()
    .describe('3D from a picture in place of shape: the path of a PNG, JPEG or WebP, traced into outlines (shapes on a transparent background, or dark shapes on a light one) and extruded.'),
  channel: z.enum(['alpha', 'dark', 'light']).optional().describe('image: what counts as the shape. Default alpha when the picture has transparency, else dark.'),
  threshold: z.number().min(0.01).max(0.99).optional().describe('image: where the edge is, 0 to 1. Default 0.5.'),
  tolerance: z.number().min(0).max(10).optional().describe('image: how loosely the outline follows the pixels. Default 0.6.')
}

tool('add_3d_object', {
  title: 'Add 3D object',
  description:
    'Adds a lit, shaded 3D object on a 3D layer: a primitive (cube, sphere, cylinder, cone, torus, capsule, pyramid, hemisphere, tube, gem, plane, star, gear, spring), an extruded doodle, a lathe (a profile turned around an axis) or a sweep (a cross-section carried along a path). Or, with text, svg or image in place of shape, 3D lettering in any font, 3D from SVG artwork, or a traced picture: one extruded part per filled shape, grouped when there are several (depth is the thickness, bevel an edge cut inside the outline). Returns its id for update_3d_object and add_modifier, its settings and an unrotated box; outlines, profiles and paths come back as point counts unless geometry is true.',
  input: { ...Object3D, shape: Object3D.shape.optional(), ...Art3D, geometry: GeometryFlag }
})

const Vec = z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() })

const ModifierFields = {
  enabled: z.boolean().optional().describe('false turns the step off without removing it.'),
  operation: z.enum(['difference', 'union', 'intersect']).optional().describe('boolean: difference cuts the other object away (default), union fuses it on, intersect keeps only the overlap.'),
  object: z.string().optional().describe('boolean, engrave, emboss: the id of the object or group it uses. A group means all its objects.'),
  hide_object: z.boolean().optional().describe('boolean: hide the object it uses, as a cutter usually is. Default true.'),
  count: z.number().int().min(2).max(1000).optional().describe('array: number of copies, the object itself included. coin-edge: number of grooves (default from the size).'),
  mode: z.enum(['linear', 'radial', 'curve']).optional().describe('array: linear steps by offset (default), radial turns around axis through center, curve follows path.'),
  offset: Vec.optional().describe('array linear: step between copies, pixels in the object\'s own axes (x right, y down, z toward the viewer). Default 1.2 widths to the right.'),
  axis: z.enum(['x', 'y', 'z']).optional().describe('array radial: the object\'s own axis the copies turn around. Default z.'),
  angle: z.number().optional().describe('array radial: degrees covered. Default 360 (copies evenly all round).'),
  center: Vec.optional().describe('array radial: the point turned around. mirror: a point the mirror planes go through (mirror half a shape across its edge). Pixels from the object\'s centre in its own axes; default its centre.'),
  path: z.array(Vec).min(2).max(400).optional().describe('array curve: the line the copies follow, pixels from the object\'s centre in its own axes.'),
  align: z.boolean().optional().describe('array curve: turn each copy along the line. Default true.'),
  axes: z.array(z.enum(['x', 'y', 'z'])).min(1).max(3).optional().describe('mirror: the object\'s own axes to mirror across, through its centre. Default ["x"].'),
  thickness: z.number().positive().optional().describe('solidify: wall thickness in pixels, grown inward.'),
  levels: z.number().int().min(1).max(4).optional().describe('subdivision: smoothing levels. Default 2.'),
  sharp: z.number().min(0).max(180).nullable().optional().describe('subdivision: edges sharper than this many degrees stay creased. Default: none (everything rounds).'),
  width: z.number().positive().optional().describe('bevel: how far edges are rounded, in pixels.'),
  index: z.number().int().min(0).optional().describe('Where in the stack (0 first). Default last. Steps run first to last.'),
  depth: z.number().positive().optional().describe('coin-edge: groove depth; engrave: cut depth (pixels).'),
  height: z.number().positive().optional().describe('emboss: how far the raised artwork stands out (pixels).'),
  fit: z.number().min(0.05).max(1).optional().describe('engrave, emboss: share of the face the artwork fills. Default 0.6.')
}

tool('add_modifier', {
  title: 'Add 3D modifier',
  description:
    'Adds a non-destructive step to a 3D object\'s modifier stack: boolean (cut, fuse or intersect with another object or group), array (linear, radial or along a curve), mirror, solidify (hollow shell), subdivision (smooth) or bevel (round sharp edges). Steps stay editable (update_modifier) and run in order. Or a recipe that sets several up at once: coin-edge (a milled rim: a hidden groove repeated around a cylinder, cut away), engrave (artwork, e.g. from add_3d_object { svg } or { text }, fitted to the face toward the viewer and cut in) and emboss (the same, raised). Returns the stack with each step\'s id, any helper objects made, and modifier_issues when a step could not run.',
  input: {
    id: z.string().describe('The object the stack belongs to.'),
    kind: z.enum(MODIFIERS_3D).optional().describe('The step to add. Give kind or recipe.'),
    recipe: z.enum(MODIFIER_RECIPES_3D).optional(),
    ...ModifierFields
  }
})

tool('update_modifier', {
  title: 'Update 3D modifier',
  description: 'Changes a step of a 3D object\'s modifier stack: any add_modifier field (not kind), enabled to toggle it, index to move it. Returns the stack.',
  input: { id: z.string().describe('The object.'), modifier: z.string().describe('The step\'s id, from the object\'s modifiers.'), ...ModifierFields }
})

tool('remove_modifier', {
  title: 'Remove 3D modifier',
  description: 'Removes a step from a 3D object\'s modifier stack. A hidden object a boolean used is shown again unless another step still uses it. Returns the stack.',
  input: { id: z.string().describe('The object.'), modifier: z.string().describe('The step\'s id.') }
})

const CurvePoint = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number().optional(),
  in: Vec.optional().describe('Handle toward the previous point, pixels from this point.'),
  out: Vec.optional().describe('Handle toward the next point, pixels from this point.')
})

tool('add_curve', {
  title: 'Add 3D curve',
  description:
    'Adds a 3D object made from a Bézier curve: as shape (default), a closed outline extruded like a doodle (depth thick, bevel an edge cut inside it); as path, a cross-section (section, stroke, thickness) carried along the curve like a sweep. A span between points with no handles is straight. The curve stays on the object: update_3d_object { curve: { points } } reshapes it. Returns the object like add_3d_object.',
  input: {
    as: z.enum(['shape', 'path']).optional(),
    points: z.array(CurvePoint).min(2).max(400).describe('The curve\'s points in canvas pixels.'),
    closed: z.boolean().optional().describe('path: join the end to the start. A shape is always closed.'),
    ...Object.fromEntries(
      (['z', 'depth', 'bevel', 'edge', 'section', 'stroke', 'thickness', 'rotation', 'color', 'finish', 'gradient', 'round', 'glow', 'opacity', 'pattern', 'surface', 'visible', 'parent', 'locked', 'name'] as const).map((k) => [
        k,
        (Object3D[k] as z.ZodType).optional()
      ])
    ),
    geometry: GeometryFlag
  }
})

tool('update_3d_object', {
  title: 'Update 3D object',
  description:
    'Moves, rotates, resizes, recolors or reshapes a 3D object. Any add_3d_object field can be changed except shape. Returns the object like add_3d_object does. Also takes a group id: then x, y, z move its pivot, rotation turns it, scale sizes it, and visible, locked, name and parent work as for objects.',
  input: {
    id: z.string(),
    ...Object.fromEntries(Object.entries(Object3D).map(([k, v]) => [k, (v as z.ZodType).optional()])),
    scale: z.number().positive().optional().describe('Groups only: uniform scale about the pivot. 1 is the size it was grouped at.'),
    curve: z
      .object({ points: z.array(CurvePoint).min(2).max(400), closed: z.boolean().optional() })
      .optional()
      .describe('Objects from add_curve only: new curve points (canvas pixels); the object is rebuilt along them.'),
    geometry: GeometryFlag
  }
})

tool('remove_3d_object', {
  title: 'Remove 3D object',
  description: 'Deletes a 3D object, a group with everything in it (ungroup_3d keeps the contents), or a light.',
  input: { id: z.string() },
  destructive: true
})

tool('group_3d_objects', {
  title: 'Group 3D objects',
  description:
    'Puts 3D objects and groups from one 3D layer in a new group, which then moves, turns and scales as one (update_3d_object with its id), and animates as one (animate_layer keyframes with object set to its id). It turns about the middle of its contents. Nothing moves on screen. Returns the group with its children and on-screen box.',
  input: {
    ids: z.array(z.string()).min(1).describe('Objects and groups to put in it.'),
    name: z.string().max(80).optional()
  }
})

tool('ungroup_3d', {
  title: 'Ungroup 3D',
  description: 'Dissolves a group. Its objects and groups go to the group\'s own parent and stay where they are on screen.',
  input: { id: z.string() }
})

const Light3D = {
  x: z.number().optional().describe('Where the light is, canvas pixels. Default: upper left of the canvas.'),
  y: z.number().optional(),
  z: z.number().optional().describe('Distance toward the viewer, pixels. Lights in front of the canvas light the faces you see.'),
  target: z
    .object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() })
    .optional()
    .describe('The point a spot, area light or sun aims at. Default: the middle of the canvas at depth 0.'),
  color: Color.optional(),
  power: z.number().min(0).max(100).optional().describe('Strength. 1 lights the canvas about as brightly as the Studio preset\'s key light. Point, spot and area lights fade with distance. Default 1.'),
  radius: z.number().min(0).optional().describe('Point, spot: size of the light in pixels (sun: degrees). Bigger gives softer shadows in a high-quality render. 0 is hard.'),
  width: z.number().positive().optional().describe('Area light: panel width, pixels. Default 300.'),
  height: z.number().positive().optional().describe('Area light: panel height, pixels. Default 300.'),
  angle: z.number().min(1).max(179).optional().describe('Spot: full cone angle, degrees. Default 45.'),
  blend: z.number().min(0).max(1).optional().describe('Spot: softness of the cone edge. Default 0.3.'),
  shadows: z.boolean().optional().describe('Point, spot and sun cast shadows (default true). Area lights give soft light and highlights but no shadows yet.'),
  visible: z.boolean().optional().describe('false turns the light off without deleting it.'),
  name: z.string().max(80).optional()
}

tool('add_3d_light', {
  title: 'Add 3D light',
  description:
    'Adds a light to the active 3D layer, on top of its lighting preset (choose preset "None" in set_3d_lighting to light with your own lights only). point shines every way; spot is a cone toward target; area is a soft panel facing target (clean studio highlights); sun is parallel light from the direction of x, y, z toward target. Returns its id for update_3d_light and remove_3d_object.',
  input: { kind: z.enum(['point', 'spot', 'area', 'sun']).describe('Default point.').optional(), ...Light3D }
})

tool('update_3d_light', {
  title: 'Update 3D light',
  description: 'Changes a light from add_3d_light: any of its fields, or its kind. Returns the light.',
  input: { id: z.string(), kind: z.enum(['point', 'spot', 'area', 'sun']).optional(), ...Light3D }
})

tool('set_3d_view', {
  title: 'Set 3D view',
  description:
    'Moves the camera of the active 3D layer. The flat view (all defaults) lines the canvas plane up with the canvas, so x and y of objects are canvas pixels; turning or moving the camera changes what is seen without moving objects. Returns the view in force.',
  input: {
    yaw: z.number().optional().describe('Degrees the camera circles around the canvas middle; positive moves it to the right.'),
    pitch: z.number().min(-85).max(85).optional().describe('Degrees the camera rises (positive looks down on the scene).'),
    zoom: z.number().min(0.05).max(20).optional().describe('2 is twice as close. Default 1.'),
    pan_x: z.number().optional().describe('Where the camera looks, pixels right of the canvas middle. Default 0.'),
    pan_y: z.number().optional().describe('Pixels below the canvas middle. Default 0.'),
    lens: z.number().min(8).max(2000).optional().describe('Millimetres on full-frame film. The canvas plane stays framed the same: 16-24 exaggerates depth, 85-200 flattens it, 1000+ is close to orthographic. Default 48.'),
    roll: z.number().optional().describe('Degrees the picture turns clockwise around the view direction. Default 0.'),
    reset: z.boolean().optional().describe('Go back to the flat view first.')
  }
})

tool('set_3d_lighting', {
  title: 'Set 3D lighting',
  description:
    'Changes the lighting of the active 3D layer: the preset (get_canvas_info lists them; "None" leaves only light objects and an HDRI), its direction and brightness, the shadow on the canvas, and HDRI surroundings. Fields left out stay as they are. Returns the lighting in force.',
  input: {
    preset: z.string().optional(),
    direction: z.number().optional().describe('Light direction in degrees around the scene (0 = from the top-left).'),
    intensity: z.number().min(0).max(3).optional().describe('Multiplier on every light, the HDRI and light objects included.'),
    shadows: z.boolean().optional().describe('The soft shadow objects cast on the canvas behind them. false leaves it out (clean cut-outs for web assets).'),
    hdri: z
      .object({
        path: z.string().describe('Absolute path of an .hdr or .exr picture of surroundings (equirectangular).'),
        rotation: z.number().optional().describe('Turns the surroundings around the vertical axis, degrees.'),
        intensity: z.number().min(0).max(10).optional().describe('Strength of its light and reflections. Default 1.'),
        background: z.boolean().optional().describe('Draw the picture behind the objects (the layer stops being transparent). Default false.')
      })
      .nullable()
      .optional()
      .describe('Lights the scene and fills reflections with a real place, in place of the preset\'s surroundings; the preset\'s lights stay. null goes back to the preset\'s surroundings.')
  }
})

tool('set_3d_render', {
  title: 'Set 3D render',
  description:
    'Sets how the active 3D layer is rendered. "high" averages many passes for soft shadows between parts, contact shading where parts meet, a soft shadow on the canvas and a glow around bright parts; "standard" is one fast pass with none of that. New 3D layers start in high. Returns the settings in force.',
  input: {
    quality: z.enum(['standard', 'high']).optional(),
    samples: z.number().int().min(8).max(256).optional().describe('Passes averaged together. More is smoother and slower. Default 48.'),
    contact: z.number().min(0).max(1).optional().describe('How much parts darken where they sit close together. Default 0.85.'),
    softness: z.number().min(0).max(30).optional().describe('Softness of shadow edges, as the apparent size of the light in degrees. Default 7.'),
    shadow: z.number().min(0).max(1).optional().describe('How dark the shadows parts cast on each other are. Default 0.9.'),
    bloom: z.number().min(0).max(3).optional().describe('Strength of the halo around glowing and very bright parts. 0 turns it off. Default 0.7.'),
    bloom_radius: z.number().min(0).max(1).optional().describe('How far the halo spreads. Default 0.55.'),
    view: z
      .enum(['neutral', 'agx', 'standard'])
      .optional()
      .describe('How light becomes screen color (the view transform), in both qualities. neutral (default) keeps picked colors true; agx is filmic and keeps very bright parts from clipping to white; standard applies no curve, so light above white clips.'),
    exposure: z.number().min(-4).max(4).optional().describe('Exposure in stops on top of the lighting preset, in both qualities. 1 doubles the light, -1 halves it. Default 0.')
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
    background: z.enum(['checker', 'white', 'transparent']).optional(),
    time: z.number().min(0).optional().describe('Show the animation frame at this many seconds, with every layer posed. Without it you see the artwork at rest.'),
    times: z.array(z.number().min(0)).min(2).max(24).optional().describe('Several moments at once: one contact sheet with each frame labeled by its time. The fastest way to judge motion, e.g. [0, 0.25, 0.5, 0.75, 1, 1.5].')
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

// ── Animation ──────────────────────────────────────────────────────────────

const Easing = z
  .string()
  .describe(`${ANIM_EASINGS.join(', ')}, or "cubic-bezier(x1, y1, x2, y2)".`)

const AnimKeyframe = z.object({
  property: z
    .string()
    .describe(
      `Layer properties: ${ANIM_PROPERTIES.join(', ')}. x, y: offset in pixels from where the layer is painted. scale, scale_x, scale_y, brightness, saturation, contrast: multipliers (1 = unchanged; a negative scale_x mirrors). ` +
        'rotation, skew_x, skew_y: degrees. opacity: 0 to 1 (multiplies the layer opacity). blur: pixels. hue: degrees of hue shift. ' +
        `With "object" (a 3D object or group id; a group turns and scales about its pivot): ${ANIM_OBJECT_PROPERTIES.join(', ')}. x, y are canvas pixels and z depth toward the viewer, rotations are absolute degrees (rotation_z clockwise), scale a multiplier, opacity 0 to 1. ` +
        `On a 3D layer without "object": ${ANIM_SCENE_PROPERTIES.join(', ')} (degrees; light_intensity 0 to 2; camera_zoom a multiplier). ` +
        'With "effect" (an effect id from set_layer_effects, or its type): any numeric setting of that effect, e.g. "progress" of reveal, "position" of shine, "offset" of gradient-overlay, "size" of outer-glow.'
    ),
  time: z.number().min(0).max(120).describe('Seconds from the start of the timeline.'),
  value: z.number(),
  easing: Easing.optional().describe(`Easing of the motion from this keyframe to the next: ${ANIM_EASINGS.join(', ')}, or "cubic-bezier(x1, y1, x2, y2)". Default ease-in-out.`),
  object: z.string().optional().describe('Animate this 3D object (its id) instead of the whole layer.'),
  effect: z.string().optional().describe('Animate a setting of this live effect (its id, or its type if the layer has one of it).')
})

const AnimLoop = z.object({
  type: z.enum(ANIM_LOOPS).describe(
    'drift: scrolls and tiles seamlessly (clouds, stars, patterns). wave: water or heat-haze ripple. float: bobs. sway: rocks. pulse: breathes in size. ' +
      'spin: turns. hue: cycles colors. flicker: candle or neon dips. shake: jitters. shimmer: glows brighter and dimmer. turntable: spins 3D objects (3D layers only). ' +
      'wiggle: smooth organic wandering (After Effects wiggle). orbit: circles around its spot. oscillate: swings any property with a waveform.'
  ),
  direction: z.enum(['right', 'left', 'up', 'down', 'up-right', 'up-left', 'down-right', 'down-left']).optional().describe('drift only. Default left.'),
  cycles: z.number().int().min(1).max(24).optional().describe('Repeats per timeline loop (drift: laps across the canvas; flicker, shake, wiggle: speed). Whole numbers keep the loop seamless.'),
  turns: z.number().int().min(-12).max(12).optional().describe('spin, hue, turntable, orbit: full turns per timeline loop. Negative turns the other way.'),
  amplitude: z.number().optional().describe('wave: height of the ripple in pixels (default 12). oscillate: how far the property swings, in its own units (degrees, pixels, or a multiplier step such as 0.1).'),
  wavelength: z.number().optional().describe('wave: distance between crests in pixels. Default 220.'),
  axis: z.enum(['horizontal', 'vertical']).optional().describe('wave: horizontal shifts rows side to side, vertical shifts columns up and down.'),
  distance: z.number().optional().describe('float: pixels. Default 14.'),
  angle: z.number().optional().describe('sway: degrees. Default 6.'),
  amount: z.number().optional().describe('pulse: % bigger; flicker: % dimmer; shake, wiggle: pixels; shimmer: % brighter.'),
  rotation: z.number().optional().describe('wiggle: degrees of wobble. Default 3.'),
  scale: z.number().optional().describe('wiggle: % of size wobble. Default 0.'),
  seed: z.number().optional().describe('wiggle: a different number gives a different path.'),
  radius_x: z.number().optional().describe('orbit: horizontal radius in pixels. Default 40.'),
  radius_y: z.number().optional().describe('orbit: vertical radius in pixels. Default 40.'),
  property: z.enum(ANIM_PROPERTIES).optional().describe('oscillate: the property to swing.'),
  waveform: z.enum(['sine', 'triangle', 'square', 'saw', 'bounce']).optional().describe('oscillate: shape of the swing. Default sine.'),
  offset: z.number().min(0).max(100).optional().describe('Phase, 0 to 100 % of a cycle. Offset copies of a loop so layers don\'t move in lockstep.')
})

const PathSpec = z
  .object({
    d: z.string().optional().describe('SVG path data in canvas pixels, e.g. "M 100 600 C 400 100, 900 900, 1200 300". A closed path (ending in Z) loops seamlessly.'),
    points: z.array(z.tuple([z.number(), z.number()])).min(2).optional().describe('Instead of d: points the route passes through; a smooth curve is drawn through them.'),
    closed: z.boolean().optional().describe('points only: join the last point back to the first.'),
    start: z.number().min(0).optional().describe('Seconds when the trip starts. Default 0.'),
    end: z.number().min(0).optional().describe('Seconds when it arrives. Default: the end of the timeline.'),
    easing: Easing.optional().describe('Easing of the trip. Default ease-in-out.'),
    orient: z.boolean().optional().describe('Turn to face the direction of travel (cars, planes, arrows, fish). Draw the artwork facing right.'),
    cycles: z.number().int().min(0).max(24).optional().describe('Laps per timeline loop instead of one trip (start, end and easing are then ignored).'),
    object: z.string().optional().describe('Move this 3D object along the path instead of the whole layer.')
  })
  .describe('Motion path: the layer\'s pivot (or a 3D object\'s center) travels along it. null removes it.')

tool('animate_layer', {
  title: 'Animate layer',
  description:
    'Animates on the timeline like After Effects or Figma Motion. Combine keyframes (values at times; the canvas tweens between them with the easing you give), ' +
    'loops (seamless repeating motion), presets (ready-made entrances, exits and emphasis), a motion path, a fixed pivot and parallax. ' +
    'Keyframes reach everything: layer transform and look, every 3D object (position, turn, scale, opacity), a 3D layer\'s lights and camera, and every numeric setting of live effects (reveal progress, shine position, glow size…). ' +
    'Give layers (several ids) plus stagger to run the same animation on each, one after another: the way to animate text split into letters, lists and grids. ' +
    'Movement is relative to how the layer is painted; scale and rotation pivot around the center of its painted pixels unless pivot is set. The whole call is one undo step. Returns the animation.',
  input: {
    layer: z.union([z.string(), z.number()]).optional().describe('Layer to animate: its id, name, or index (0 = bottom). Defaults to the active layer, or the layer of the 3D object named in the keyframes.'),
    layers: z.array(z.union([z.string(), z.number()])).min(1).max(300).optional().describe('Several layers to animate the same way, in order. Times shift by stagger for each.'),
    stagger: z.number().min(0).max(10).optional().describe('With layers: seconds between one layer\'s animation and the next. Typical 0.03 to 0.12.'),
    keyframes: z.array(AnimKeyframe).max(1000).optional(),
    loops: z.array(AnimLoop).max(20).optional(),
    presets: z
      .array(
        z.object({
          name: z.enum(ANIM_PRESETS),
          time: z.number().min(0).optional().describe('Seconds. Entrances start here, exits end here. Default: the playhead.'),
          duration: z.number().positive().max(120).optional().describe('Seconds. Each preset has a sensible default.')
        })
      )
      .max(20)
      .optional(),
    path: PathSpec.nullable().optional(),
    pivot: z.object({ x: z.number(), y: z.number() }).nullable().optional().describe('Fixed point (canvas pixels) that scale, rotation and paths use, e.g. the hinge of a door or the base of a flower. null goes back to the middle of the artwork.'),
    parallax: z.number().min(-5).max(5).optional().describe('How strongly animate_camera moves this layer: 1 normal, 0.3 a far background, 1.8 a near foreground, 0 fixed to the frame (titles, UI).'),
    clear: z.boolean().optional().describe('Remove the layer\'s existing animation first.'),
    tile: z.boolean().optional().describe('Repeat the layer edge to edge when it moves (seamless backgrounds). drift turns this on by itself.')
  }
})

tool('animate_camera', {
  title: 'Animate camera',
  description:
    'Moves a camera over the whole picture: pans, push-ins, zoom-outs, rolls. Each layer follows it by its parallax (set with animate_layer), so far layers drift slowly and near ones fast for real depth; parallax 0 keeps titles fixed. ' +
    'x and y pan in canvas pixels (positive moves the view right and down), zoom is a multiplier (2 = twice as close), rotation degrees. One undo step.',
  input: {
    keyframes: z
      .array(
        z.object({
          property: z.enum(ANIM_CAMERA_PROPERTIES),
          time: z.number().min(0).max(120),
          value: z.number(),
          easing: Easing.optional()
        })
      )
      .max(400)
      .optional(),
    clear: z.boolean().optional().describe('Remove the camera\'s keyframes first.')
  }
})

tool('set_timeline', {
  title: 'Set timeline',
  description:
    'Sets the animation length, frame rate and looping; opens or closes the Motion timeline for the user, moves the playhead, and plays or pauses the preview. Returns the timeline and every animated layer.',
  input: {
    duration: z.number().positive().max(120).optional().describe('Seconds. Default 5.'),
    fps: z.number().int().optional().describe('12, 15, 24, 25, 30, 50 or 60. Default 30.'),
    loop: z.boolean().optional().describe('Play from the start again at the end. Default true.'),
    show: z.boolean().optional().describe('Open (true) or close (false) the timeline in the app.'),
    time: z.number().min(0).optional().describe('Move the playhead to this many seconds.'),
    play: z.boolean().optional().describe('Start (true) or stop (false) the preview on the user\'s canvas.')
  }
})

/** Inputs shared by tools that run as jobs. */
const JobInput = {
  wait_seconds: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe('How long to wait for the result before answering with a job id instead. Default 100. A long export keeps running either way; get_job collects its result.'),
  background: z.boolean().optional().describe('Answer at once with a job id and let the work run on; same as wait_seconds: 0.')
}

const JOB_NOTE =
  ' Runs as a job: if it takes longer than wait_seconds, the answer is { job, status: "running", progress } and get_job { id, wait_seconds } returns the result when it is done. While it runs, other drawing calls are refused.'

tool('get_job', {
  title: 'Get job',
  description:
    'Reports a long-running job (export_animation, export_frames, export_web_sidebar): status (running, done, failed, cancelled), progress in percent, and the result once done. Without id, the most recent job. wait_seconds waits for it to finish first.',
  input: {
    id: z.string().optional().describe('The job id from the call that started it. Default: the most recent job.'),
    wait_seconds: z.number().min(0).max(100).optional().describe('Wait up to this long for the job to end before answering. Default 0.')
  },
  readOnly: true
})

tool('cancel_job', {
  title: 'Cancel job',
  description: 'Stops a running job. Files it already wrote stay. Without id, the running job.',
  input: { id: z.string().optional() }
})

tool('export_animation', {
  title: 'Export animation',
  description:
    'Renders the animation to a file; the extension picks the format: .mp4, .webm or .gif. Video records in real time, so it takes as long as the animation plays. Relative paths are resolved from the current working directory. Only export when the user asks.' + JOB_NOTE,
  input: {
    path: z.string().min(1),
    scale: z.number().min(0.1).max(1).optional().describe('Output size relative to the canvas. Default 1 for video, 0.5 for GIF.'),
    repeat: z.number().int().min(1).max(10).optional().describe('Video only: how many times the animation plays in the file.'),
    transparent: z.boolean().optional().describe('GIF only: keep transparent areas clear instead of white.'),
    ...JobInput
  },
  run: async (args) => text(await bridge.call('export_animation', { ...args, path: expandPath(String(args.path)) }))
})

tool('export_frames', {
  title: 'Export frames',
  description:
    'Writes the animation as numbered PNG frames, or as one sprite sheet PNG plus a JSON file with its grid (for games, CSS steps() animations and web components). Transparent by default. Only export when the user asks.' + JOB_NOTE,
  input: {
    folder: z.string().min(1).describe('Folder to write into; created if missing. Relative paths are resolved from the current working directory.'),
    mode: z.enum(['sequence', 'sprite-sheet']).optional().describe('Default sequence.'),
    name: z.string().optional().describe('File name stem. Default "frame".'),
    scale: z.number().min(0.05).max(1).optional().describe('Frame size relative to the canvas. Default 1.'),
    fps: z.number().int().min(1).max(60).optional().describe('Frames per second to sample. Default: the timeline\'s.'),
    columns: z.number().int().min(1).max(200).optional().describe('sprite-sheet: frames per row. Default: a square grid.'),
    transparent: z.boolean().optional().describe('Keep transparent areas clear. Default true; false fills white.'),
    ...JobInput
  },
  run: async (args) => text(await bridge.call('export_frames', { ...args, folder: expandPath(String(args.folder)) }))
})

// ── Live effects, generators and fonts ─────────────────────────────────────

const FxEntry = z
  .object({ type: z.enum(FX_TYPES) })
  .catchall(z.union([z.number(), z.string(), z.boolean()]))
  .describe('An effect and any of its settings, e.g. {"type":"outer-glow","color":"#00e5ff","size":30}. get_canvas_info lists every setting (layer_effects).')

const GenSettings = z
  .record(z.string(), z.union([z.number(), z.string(), z.boolean()]))
  .describe('Generator settings, e.g. {"count":300,"colors":"#ffd166,#ff8c42","glow":12} for particles or {"color1":"#7b2ff7","speed":2} for mesh-gradient.')

tool('set_layer_effects', {
  title: 'Set layer effects',
  description:
    'Live, non-destructive effects on a layer, like Photoshop layer styles plus motion design effects. They stay editable, show up in exports, and every numeric setting can be keyframed (animate_layer keyframes with effect). Effects apply in order, top first. ' +
    'Types: drop-shadow, outer-glow, inner-shadow, inner-glow, long-shadow, stroke, color-overlay, gradient-overlay (animate offset for flowing color), shine (a light band sweeping across; cycles sweeps it by itself), bloom, chromatic (RGB split), glitch, noise (film grain), scanlines, pixelate, reflection, ' +
    'reveal (wipe, iris, split, blinds, clock or diagonal: animate progress 0 → 1), backdrop-blur (frosted glass: blurs what is behind the layer\'s shape, so paint a translucent rounded rectangle and add it), motion-blur (smears movement while the layer moves). ' +
    'look adds a ready-made stack: neon, soft-shadow, glass, sticker, gold, chrome, glitch, retro, dreamy, hologram, embossed. ' +
    'Also sets masking: clip (show only inside the layer below) and matte (show only where another layer has pixels; that layer hides and can be animated, a track matte). One undo step. Returns the layer\'s effects with their ids.',
  input: {
    layer: LayerRef.describe('Layer to style: id, name, or index. Defaults to the active layer.'),
    add: z.array(FxEntry).max(20).optional().describe('Effects to add, in order.'),
    update: z
      .array(z.object({ id: z.string().describe('Effect id (or type).'), on: z.boolean().optional() }).catchall(z.union([z.number(), z.string(), z.boolean()])))
      .max(20)
      .optional()
      .describe('Change settings of existing effects, e.g. {"id":"lfx…","opacity":0.5}.'),
    remove: z.array(z.string()).max(20).optional().describe('Effect ids (or types) to remove.'),
    look: z.enum(FX_LOOKS).optional(),
    clear: z.boolean().optional().describe('Remove every effect first.'),
    clip: z.boolean().optional().describe('Clip this layer to the layer below.'),
    matte: z
      .object({ layer: z.union([z.string(), z.number()]), mode: z.enum(MATTE_MODES).optional().describe('alpha (default), alpha-inverted, luma, luma-inverted.') })
      .nullable()
      .optional()
      .describe('Track matte; null removes it.')
  }
})

tool('add_generator_layer', {
  title: 'Add generator layer',
  description:
    'Adds a layer that draws itself every frame and loops seamlessly: animated backgrounds and atmosphere. ' +
    'particles (style: snow, rain, sparks, embers, confetti, stars, bokeh, fireflies, bubbles, dust, hearts, petals; with count, size, speed, direction, spread, colors, opacity, glow), ' +
    'mesh-gradient (drifting blobs of color, the modern hero background), grid (synthwave floor with a striped sun), rays (turning sunburst), starfield (warp speed), waves (layered ocean or footer waves), code-rain. ' +
    'Pass settings in settings; get_canvas_info lists them (generators). Put particles above your artwork for atmosphere, gradients and grids below it. Returns the layer.',
  input: {
    type: z.enum(GENERATOR_TYPES),
    name: z.string().optional(),
    style: z.enum(PARTICLE_STYLES).optional().describe('particles only: the kind of particle; sets good defaults for everything else.'),
    settings: GenSettings.optional()
  },
  run: async (args) => {
    const { settings, ...rest } = args as { settings?: Record<string, unknown> }
    return text(await bridge.call('add_generator_layer', { ...(settings ?? {}), ...rest }))
  }
})

tool('update_generator', {
  title: 'Update generator',
  description: 'Changes settings of a generator layer (settings, as in add_generator_layer), or bake: true keeps its current frame as ordinary pixels.',
  input: {
    layer: z.union([z.string(), z.number()]),
    settings: GenSettings.optional(),
    bake: z.boolean().optional()
  },
  run: async (args) => {
    const { settings, ...rest } = args as { settings?: Record<string, unknown> }
    return text(await bridge.call('update_generator', { ...(settings ?? {}), ...rest }))
  }
})

tool('load_font', {
  title: 'Load font',
  description:
    'Makes a font available for draw_text and draw_svg: any Google Fonts family by name (downloaded once and cached; e.g. Inter, Space Grotesk, Poppins, Sora, Outfit, Syne, Bebas Neue, Playfair Display, JetBrains Mono), or a .ttf/.otf/.woff/.woff2 file. ' +
    'Good UI designs live on typography: load the family first, then use it with weight and letter_spacing.',
  input: {
    family: z.string().optional().describe('Google Fonts family name.'),
    weights: z.array(z.number().int().min(100).max(900)).max(9).optional().describe('Weights to load. Default [400, 500, 600, 700, 800].'),
    italic: z.boolean().optional(),
    path: z.string().optional().describe('A font file instead of a Google font.')
  },
  run: async (args) => text(await bridge.call('load_font', typeof args.path === 'string' && args.path ? { ...args, path: expandPath(args.path) } : args))
})

// ── Web export ─────────────────────────────────────────────────────────────

const LayerName = z.union([z.string(), z.number()]).describe('A layer id, name, or index (0 = bottom).')

tool('export_web_sidebar', {
  title: 'Export web sidebar',
  description:
    'Turns the picture into a navigation sidebar for a website and writes it to a folder: index.html (a working preview with install steps), sidebar.css, sidebar.js and an icons folder. ' +
    'Each item is one layer (or several drawn together), rendered frame by frame into a sprite sheet, so 3D objects keep their lighting and turn when the visitor hovers. ' +
    'The bar is a thick slab with raised keys; it has light and dark themes (system setting, or data-theme on <html>, with an animated switch), collapses to an icon rail, and needs no libraries. ' +
    'Give an item a panel and pressing it swings a tray of sub-links out from under the bar instead of leaving the page. ' +
    'Prepare the canvas first: one icon per layer, ideally a 3D layer each, at least as large on the canvas as icon_size. Only export when the user asks.' + JOB_NOTE,
  input: {
    folder: z.string().min(1).describe('Folder to write into; it is created if missing. Relative paths are resolved from the current working directory.'),
    items: z
      .array(
        z.object({
          layer: LayerName.optional().describe('The layer that is this item\'s icon.'),
          layers: z.array(LayerName).min(1).max(8).optional().describe('Instead of layer: several layers drawn together as one icon, bottom first.'),
          label: z.string().optional().describe('Text of the link. Defaults to the layer name.'),
          href: z.string().optional().describe('Where the link goes, e.g. "/pricing.html". Default "#".'),
          active: z.boolean().optional().describe('Mark this item as the current page (shown lit up). Default: the first item.'),
          motion: z.enum(WEB_ICON_MOTIONS).optional().describe('How this one icon moves, when it should differ from motion below.'),
          panel: z
            .object({
              title: z.string().max(60).optional().describe('Heading of the panel. Defaults to the item\'s label.'),
              links: z
                .array(
                  z.object({
                    label: z.string().min(1),
                    href: z.string().optional().describe('Where the link goes. Default "#".'),
                    note: z.string().max(80).optional().describe('A second, quieter line under the label.')
                  })
                )
                .min(1)
                .max(24)
            })
            .optional()
            .describe('A panel of sub-links that slides out beside the bar when this item is pressed. Omit for a plain link.')
        })
      )
      .min(1)
      .max(24)
      .optional()
      .describe('The links, top to bottom. Default: every visible layer that isn\'t a background, in the order the layers are arranged on the canvas.'),
    socials: z
      .array(
        z.object({
          layer: LayerName.optional().describe('The layer that is this icon.'),
          layers: z.array(LayerName).min(1).max(8).optional().describe('Instead of layer: several layers drawn together as one icon, bottom first.'),
          label: z.string().optional().describe('Name of the network, shown under the icon. Defaults to the layer name.'),
          href: z.string().optional().describe('Address of the profile, e.g. "https://discord.gg/abc". Default "#".'),
          motion: z.enum(WEB_ICON_MOTIONS).optional()
        })
      )
      .max(12)
      .optional()
      .describe('Icons for a row of social links to put in the footer of the site. They are rendered like the icons of the bar and written as their own block of markup; index.html shows where to paste it.'),
    lean: z.number().min(-30).max(30).optional().describe('Tips every 3D icon toward the viewer by this many degrees in every frame. Unlike tilting the objects themselves, it holds through a full spin, so a glossy back never mirrors the lights above. Default 0.'),
    title: z.string().max(60).optional().describe('Name shown at the top of the bar. Omit for none.'),
    accent: Color.optional().describe('Color of the brand ball, the indicator light and the focus ring. Default #ff5a36.'),
    motion: z
      .enum(WEB_ICON_MOTIONS)
      .optional()
      .describe('How icons move on hover. auto (default): a layer animated with animate_layer plays one loop of the timeline, other 3D icons rock from side to side. wobble: 3D icons rock. spin: 3D icons make a full turn. still: one frame only.'),
    icon_size: z.number().int().min(48).max(320).optional().describe('Pixel size of one sprite frame. Default 128, which stays sharp for icons shown up to 64 px.'),
    frames: z.number().int().min(2).max(72).optional().describe('Frames per animated icon. Default 36. More is smoother and heavier.'),
    straighten: z.boolean().optional().describe('Render every 3D icon as if it sat in the middle of the canvas, so all share one viewing angle wherever they are placed. Default true.'),
    side: z.enum(['left', 'right']).optional().describe('Which side of the page the bar is built for. Default left.'),
    ...JobInput
  },
  run: async (args) => text(await bridge.call('export_web_sidebar', { ...args, folder: expandPath(String(args.folder)) }))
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
