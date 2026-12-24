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
  BLEND_NAMES, BRUSH_KINDS, FINISHES_3D, METAL_FINISHES_3D, FX_LOOKS, FX_TYPES, GENERATOR_TYPES, MATTE_MODES, PARTICLE_STYLES, SHAPE_OP_TYPES,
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

Detailed objects (a wheel, a watch, a machine, a tool, furniture, a product, a vehicle), asked for in however few words:
- Build with build_3d: one script with real sizes. Know the real thing first: which parts it has, how they are held together, what is printed on it. Then design your own version; never the same one twice (rand, pick, another accent colour, other proportions).
- Do these without being asked: at least three materials with a second metal, one accent colour on a few small parts, every edge bevelled, bolts and other small hardware, engraved or printed markings from a made-up maker, a finished back, a stand or something else to rest on.
- Materials by name: 129 metals in 16 finishes ("brushed titanium", "turned black anodised aluminium"), carbon and other cloths. save_material { list: true } names them all.
- Then set_studio (dark for metal and carbon), render_views to see it from every side, and check_finish. Look for parts that float, cut through each other or are cut off, text that is mirrored or covered, and areas that are only black or only white. Fix, and look again. Finish with render_views, one view at a time, at width 2560 and 64 samples.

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

/** An answer whose `picture` (or a finished job's) is a PNG: shown as one, with the rest as text. */
function pictured(r: Record<string, unknown>): ToolResult {
  const inner = r.result as Record<string, unknown> | undefined
  const picture = r.picture ?? inner?.picture
  if (typeof picture !== 'string') return text(r)
  const { picture: _a, ...rest } = r
  if (inner?.picture) {
    const { picture: _b, ...kept } = inner
    rest.result = kept
  }
  return { content: [{ type: 'image', data: picture, mimeType: 'image/png' }, { type: 'text', text: JSON.stringify(rest) }] }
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
    'Adds a lit, shaded 3D object on a 3D layer (or a 2D layer as a card in 3D, with card): a primitive (cube, sphere, cylinder, cone, torus, capsule, pyramid, hemisphere, tube, gem, plane, star, gear, spring), an extruded doodle, a lathe (a profile turned around an axis) or a sweep (a cross-section carried along a path). Or, with text, svg or image in place of shape, 3D lettering in any font, 3D from SVG artwork, or a traced picture: one extruded part per filled shape, grouped when there are several (depth is the thickness, bevel an edge cut inside the outline). Returns its id for update_3d_object and add_modifier, its settings and an unrotated box; outlines, profiles and paths come back as point counts unless geometry is true.',
  input: {
    ...Object3D, shape: Object3D.shape.optional(), ...Art3D, geometry: GeometryFlag,
    card: z.union([z.string(), z.object({ layer: z.string(), hide_layer: z.boolean().optional() })]).optional().describe(
      'In place of shape: a 2D layer (id or name) standing in 3D as a flat card, its clear pixels cut away, at the spot its pixels fill (or x, y, z). It turns, moves, animates, casts shadows and renders like any object (parallax planes, a sticker on a box). The layer is hidden (hide_layer: false keeps it).'
    )
  }
})

const Vec = z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() })

const ModifierFields = {
  enabled: z.boolean().optional().describe('false turns the step off without removing it.'),
  operation: z.enum(['difference', 'union', 'intersect']).optional().describe('boolean: difference cuts the other object away (default), union fuses it on, intersect keeps only the overlap.'),
  object: z.string().optional().describe('boolean, engrave, emboss: the id of the object or group it uses. scatter: the object or group whose surface the copies sit on. A group means all its objects.'),
  hide_object: z.boolean().optional().describe('boolean: hide the object it uses, as a cutter usually is. Default true.'),
  count: z.number().int().min(1).max(5000).optional().describe('array: number of copies, the object itself included (2 to 1000). scatter: copies on the surface (default 60). coin-edge: number of grooves (default from the size).'),
  mode: z.enum(['linear', 'radial', 'curve']).optional().describe('array: linear steps by offset (default), radial turns around axis through center, curve follows path.'),
  offset: Vec.optional().describe('array linear: step between copies, pixels in the object\'s own axes (x right, y down, z toward the viewer). Default 1.2 widths to the right.'),
  axis: z.enum(['x', 'y', 'z']).optional().describe('array radial: the object\'s own axis the copies turn around. Default z.'),
  angle: z.number().optional().describe('array radial: degrees covered. Default 360 (copies evenly all round).'),
  center: Vec.optional().describe('array radial: the point turned around. mirror: a point the mirror planes go through (mirror half a shape across its edge). Pixels from the object\'s centre in its own axes; default its centre.'),
  path: z.array(Vec).min(2).max(400).optional().describe('array curve: the line the copies follow, pixels from the object\'s centre in its own axes.'),
  align: z.boolean().optional().describe('array curve: turn each copy along the line. scatter: stand each copy along the surface\'s normal (false: all upright). Default true.'),
  seed: z.number().int().optional().describe('scatter: a different seed gives a different random spread.'),
  scale: z.tuple([z.number().positive(), z.number().positive()]).optional().describe('scatter: each copy\'s size, [min, max] times the object\'s. Default [0.7, 1.3].'),
  turn: z.number().min(0).max(360).optional().describe('scatter: random turn about the normal, degrees. Default 360; 0 keeps every copy facing the same way.'),
  facing: z.enum(['all', 'up']).optional().describe('scatter: up puts copies only on faces that point up (grass on a hill, not under it). Default all.'),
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
    'Adds a non-destructive step to a 3D object\'s modifier stack: boolean (cut, fuse or intersect with another object or group), array (linear, radial or along a curve), mirror, solidify (hollow shell), subdivision (smooth), bevel (round sharp edges) or scatter (count copies of the object strewn over another object\'s surface by area, each standing on the face with random turn and size from seed: rocks on terrain, studs on a slab, grass with facing up; the object\'s own shape becomes the copies). Steps stay editable (update_modifier) and run in order. Or a recipe that sets several up at once: coin-edge (a milled rim: a hidden groove repeated around a cylinder, cut away), engrave (artwork, e.g. from add_3d_object { svg } or { text }, fitted to the face toward the viewer and cut in) and emboss (the same, raised). Returns the stack with each step\'s id, any helper objects made, and modifier_issues when a step could not run.',
  input: {
    id: z.string().describe('The object the stack belongs to.'),
    kind: z.enum(MODIFIERS_3D).optional().describe('The step to add. Give kind or recipe.'),
    recipe: z.enum(MODIFIER_RECIPES_3D).optional(),
    ...ModifierFields
  }
})

const GeoValue = z.union([z.number(), z.boolean(), z.string(), z.array(z.number()), z.array(z.record(z.string(), z.unknown())), z.array(z.array(z.number())), z.null()])
const GeoPort = z.object({
  name: z.string(), kind: z.enum(['geometry', 'float', 'int', 'bool', 'vector', 'rotation', 'color', 'string', 'object']).optional().describe('Default float.'),
  default: GeoValue.optional(), min: z.number().optional(), max: z.number().optional(), step: z.number().optional(), note: z.string().optional()
})
const GeoNodes = z.array(z.object({
  id: z.string().optional().describe('A short name of your own: wires and later changes use it.'), type: z.string(),
  values: z.record(z.string(), GeoValue).optional().describe('Settings, and constants for inputs with no wire.'), label: z.string().optional(), off: z.boolean().optional(), x: z.number().optional(), y: z.number().optional()
}))
const GeoLinks = z.array(z.string()).describe('Wires: "node.output > node.input". Without names, the first output and the first input of that kind.')

tool('geometry_nodes', {
  title: 'Geometry nodes',
  description:
    'Procedural 3D, like Blender\'s geometry nodes: a graph of nodes makes or changes an object\'s shape, stays editable, and has sliders. For anything repeated, scattered, grown, or meant to be varied: forests, grass, crowds of parts, cities, chains, cables, cladding, scales, ornaments, abstract sculpture. Copies cost almost nothing (a hundred thousand are fine), so scatter detailed things freely.\n' +
    'Without id: makes a new object from ready (a ready-made graph; list_geometry_nodes shows them) or graph. With id: puts the graph on that object (its shape is what goes in), or changes the one it has: inputs sets sliders, ops edits the graph, graph or ready replaces it, step "new" adds a second one.\n' +
    'UNITS: pixels, x right, y up, z toward the viewer; ground things lie on y = 0; angles in degrees, turns as [x, y, z]. A new object is as big as what it makes; size gives its longest side.\n' +
    'A GRAPH: { name, inputs: [{ name: "Count", kind: "int", default: 40, min: 1, max: 500 }], nodes: [...], links: [...], groups: [...] }. It needs a node of type group_input (id "in") if it has inputs, and one of type group_output (id "out") that the result goes into: "all > out.Geometry". To be given the object\'s shape, start inputs with { name: "Geometry", kind: "geometry" }. ' +
    'Numbers may differ from point to point: wire position, index, normal, noise, random_value and the like into other nodes and each point gets its own. A value is worked out on the geometry of the node it goes into. capture or store keep one for later.\n' +
    'Example, stones on a ring: nodes [{id:"in",type:"group_input"},{id:"ring",type:"curve_circle",values:{radius:200}},{id:"at",type:"curve_to_points",values:{count:24}},{id:"stone",type:"ico_sphere",values:{radius:18,detail:3}},{id:"n",type:"noise",values:{scale:20}},{id:"rough",type:"displace"},{id:"r",type:"random_value",values:{min:0.6,max:1.4}},{id:"put",type:"instance_on_points"},{id:"look",type:"set_material",values:{color:"#8b8378",finish:"matte"}},{id:"out",type:"group_output"}], links ["ring > at.geometry","at.geometry > put.points","stone > rough.geometry","n.value > rough.distance","rough > look.geometry","look > put.instance","r > put.scale","put > out.Geometry"].\n' +
    'GROUPS are graphs of their own ({ id, name, inputs, outputs, nodes, links }) that group nodes run (values.group names one). repeat runs one again and again, feeding outputs back into inputs of the same name; for_each runs one for every point, face, piece or copy; simulate once a frame.\n' +
    'Give a finished thing at least two materials (set_material, before copying), vary size, turn and colour of copies (random_value, set_color), bevel hard edges, and expose what someone would want to change as inputs with a min and max. The answer says how much came out, how big it is, how long it took and what went wrong. Look at it with render_3d.',
  input: {
    id: z.string().optional().describe('The object. Leave out to make a new one.'),
    step: z.string().optional().describe('Which geometry nodes step, when it has several; "new" adds another after them.'),
    ready: z.string().optional().describe('A ready-made graph: scatter-object, grass, rocks, tree, fence, chain, rope, cables, bolts, city, bricks, stairs, beads, panels, wireframe, voxels. Things that run along a line follow the object\'s curve when it is one (add_curve).'),
    graph: z.object({
      name: z.string().optional(), note: z.string().optional(), inputs: z.array(GeoPort).optional(), outputs: z.array(GeoPort).optional(), nodes: GeoNodes, links: GeoLinks.optional(),
      groups: z.array(z.object({ id: z.string(), name: z.string().optional(), note: z.string().optional(), inputs: z.array(GeoPort).optional(), outputs: z.array(GeoPort).optional().describe('Default one geometry called Geometry.'), nodes: GeoNodes, links: GeoLinks.optional() })).optional(),
      frames: z.array(z.object({ id: z.string().optional(), label: z.string(), nodes: z.array(z.string()) })).optional()
    }).optional(),
    inputs: z.record(z.string(), GeoValue).optional().describe('Slider values by name: { Count: 80, Seed: 3 }. An object input takes an object or group id.'),
    ops: z.array(z.object({
      op: z.enum(['add', 'set', 'remove', 'connect', 'disconnect', 'input', 'output', 'remove_input', 'remove_output', 'group', 'ungroup', 'use', 'rename']),
      in: z.string().optional().describe('The group to change; without it the graph itself.'),
      type: z.string().optional(), id: z.string().optional(), node: z.string().optional(), nodes: z.array(z.string()).optional(), values: z.record(z.string(), GeoValue).optional(), label: z.string().optional(), off: z.boolean().optional(),
      link: z.string().optional(), links: z.array(z.string()).optional(), input: GeoPort.optional(), output: GeoPort.optional(), name: z.string().optional(), ready: z.string().optional()
    })).optional().describe('Small changes in a row: { op: "add", id, type, values, links }, { op: "set", node, values, off }, { op: "remove", nodes }, { op: "connect", links }, { op: "disconnect", links: ["a.out > b.in"] or ["b.in"] }, { op: "input", input: { name, kind, default, min, max } } (name: the old name, to rename), { op: "group", nodes, name }, { op: "ungroup", node }, { op: "use", ready } puts a ready-made graph in as one node. All or none are made.'),
    own: z.boolean().optional().describe('Objects copied from each other share a graph. true: change it for this one only.'),
    on: z.boolean().optional().describe('false turns the step off.'),
    remove: z.boolean().optional().describe('Takes the graph off the object.'),
    real: z.boolean().optional().describe('Ends the graph: what it made becomes ordinary models (a group with one for each material), for painting, sculpting, unwrapping and editing by hand.'),
    x: z.number().optional().describe('New object: where its middle goes on the canvas. Default the middle.'), y: z.number().optional(), z: z.number().optional(),
    size: z.number().positive().optional().describe('New object: pixels its longest side takes. Default the size the graph makes it.'),
    rotation: Vec.optional().describe('New object: degrees. Default a view a little from above.'),
    name: z.string().optional(), color: z.string().optional(), finish: z.enum(FINISHES_3D).optional()
  }
})

tool('explain_geometry', {
  title: 'Explain a graph',
  description: 'A geometry nodes graph as it is now, ready to change: its inputs and their values, nodes, wires and groups, the values stored on the geometry, and for each node what came out of it, how long it took and what is wrong with it. node limits the reports to one (a node in a group is "group/node").',
  input: { id: z.string().describe('The object.'), step: z.string().optional(), node: z.string().optional() },
  readOnly: true
})

tool('list_geometry_nodes', {
  title: 'Geometry nodes there are',
  description: 'Every node by kind, and the ready-made graphs with their sliders. find ("curve thickness", "scatter", "random") tells the inputs, settings and outputs of the nodes that fit; look nodes up before you use them for the first time. ready returns a ready-made graph in full, to learn from or start from.',
  input: { find: z.string().optional(), ready: z.string().optional() },
  readOnly: true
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

const SurfacePoint = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number().optional(),
  sharp: z.boolean().optional().describe('A corner: the surface bends sharply along this point\'s line instead of running on smoothly.'),
  round: z.number().min(0).optional().describe('Rounds that corner over this many pixels either side.')
})
const SurfaceCurveSpec = z.object({
  points: z.array(SurfacePoint).min(2).max(200),
  sharp: z.boolean().optional().describe('This whole curve is a sharp line across the surface.'),
  round: z.number().min(0).optional().describe('Rounds that line over this many pixels either side.')
})
const Side = z.enum(['front', 'back', 'left', 'right', 'top', 'bottom'])

tool('surface_3d', {
  title: 'Surface through curves',
  description:
    'Makes a smooth surface through a few curves, the way car bodies, hulls, bottles and helmets are designed. Give section curves in order (say, cross-sections of a car from nose to tail); the surface goes through every one, and its curvature runs on across them, so reflections stay clean. ' +
    'Points match by number: point 3 of every curve makes one line along the body, so give each curve the same number of points and keep each number on the same feature (sill, waistline, roof edge). A sharp point makes that line a crisp crease; round softens it. Curves with fewer points are matched corner to corner. ' +
    'Few, well-placed points make the best surface: 4 to 7 per curve. guides are curves running the other way that the surface follows between sections; each must touch every section curve. mirror makes the other half: curves that start or end on the plane join there without a seam. ' +
    'thickness gives it an inner side (needed for a body with doors: cut_panel). The curves stay on the object: call again with id and new curves, or set_points, to reshape it. x and y in canvas pixels (y down), z toward the viewer. Check the result with check_surface. Returns the object like add_3d_object, with notes.',
  input: {
    id: z.string().optional().describe('Reshape this surface instead of making a new one.'),
    curves: z.array(SurfaceCurveSpec).min(2).max(100).optional().describe('Required for a new surface.'),
    guides: z.array(SurfaceCurveSpec).max(40).optional().describe('[] removes them.'),
    set_points: z
      .array(z.object({ curve: z.number().int().min(0), point: z.number().int().min(0), guide: z.boolean().optional(), x: z.number().optional(), y: z.number().optional(), z: z.number().optional(), sharp: z.boolean().optional(), round: z.number().min(0).optional() }))
      .max(400)
      .optional()
      .describe('With id: moves single points (numbers count from 0).'),
    closed: z.boolean().optional().describe('Each curve is a closed loop (a tube, a bottle).'),
    loop: z.boolean().optional().describe('The last curve joins the first (a ring).'),
    straight: z.boolean().optional().describe('Straight between curves instead of smooth.'),
    mirror: z.union([z.enum(['x', 'y', 'z']), z.object({ axis: z.enum(['x', 'y', 'z']), at: z.number().optional().describe('Where the plane is. Default the canvas middle, and 0 for z.') })]).nullable().optional(),
    thickness: z.number().min(0).optional().describe('Pixels, inward. Default 0: a single sheet.'),
    caps: z.boolean().optional().describe('closed: flat faces over the first and last curve.'),
    detail: z.number().positive().optional().describe('Size of a face, pixels. Default 1/150 of the surface\'s diagonal.'),
    flip: z.boolean().optional().describe('Turn it inside out, if the wrong side faces out.'),
    ...Object.fromEntries((['color', 'finish', 'gradient', 'glow', 'opacity', 'pattern', 'surface', 'visible', 'parent', 'locked', 'name'] as const).map((k) => [k, (Object3D[k] as z.ZodType).optional()])),
    geometry: z.boolean().optional().describe('Also return the curves as they are now (surface_curves).')
  }
})

tool('build_3d', {
  title: 'Build an object from a script',
  description:
    'The way to make hard, detailed objects (wheels, machines, watches, tools, furniture, vehicles, products): one JavaScript script builds every part with exact sizes, and each becomes an object with its own material, in one group. Far quicker and finer than placing objects one by one. ' +
    'Everything in the script uses x right, y up, z toward the viewer, any unit you like (mm is good), degrees. Flat things face the viewer and are z thick; round things turn about z. Parts are never changed: every method returns a new one.\n' +
    'OUTLINES are lists of [x, y] or [x, y, round]: rect(w, h, round), circle(r, seg), polygon(r, sides, round), slot(length, width), arc(r, from, to), curve(points, steps, closed) for a smooth line, polar(r, deg, z) for a point.\n' +
    'SHAPES: plate(outline, { thick, holes: [outline], bevel, steps }) flat piece with rounded edges; bevel may be [front, back]. box(w, h, d, { bevel, round }). rod(r, length, { bevel, seg }). tube(r, inner, length, { bevel }). ball(r). ' +
    'turn([[radius, z, round], ...], { seg, bevel, loop, from, to }) turns a profile about z; loop: true for a ring or tyre section; seg 160+ for big circles. sweep([[x,y,z], ...], radius or outline, { closed, smooth, twist, scale: t => k, up }) bars, cables, handles. ' +
    'loft([ring, ring, ...]) joins rings of [x,y,z]. sheet((u, v) => [x, y, z], { nu, nv, loopU, loopV, thick }) any surface: blades, spokes, shells. mesh(points, faces). text("R19", { size: capital height, depth, font, spacing, align, circle: { r, at, flip } }) raised print, or a tool to engrave with.\n' +
    'BLENDED SOLIDS, for anything cast, moulded or milled from one piece, whose parts run into each other with fillets (spokes into a hub, handles, brackets, housings): form((x, y, z) => distance, { min: [x,y,z], max: [x,y,z], cell, tolerance, lay }). The distance is below 0 inside, about true length outside. ' +
    'sd has the pieces: sd.ball(x,y,z,r), sd.box(x,y,z, half w, half h, half d, round), sd.rect(x,y, half w, half h, round) for sections, sd.bar(x,y,z,[a],[b],ra,rb), sd.rod(x,y,z,r,half length,edge), sd.ring(x,y,z,r,thick); and joins them: sd.blend(a, b, fillet), sd.both(a, b, round) where both are, sd.carve(a, b, round) a without b, sd.chamfer(a, b, width). ' +
    'For wheels use { around: 5, r: [in, out], z: [from, to] }: only the sector centred on +x is worked out, mirrored in y so its sides match, and it is repeated without a seam. cell about 0.5% of the size; edge rounds of at least one cell. tolerance (a hundredth of a cell) sets how many triangles flat areas keep. lay: (p, normal, sheet) => [u, v, sheet] says how cloth lies.\n' +
    'HARDWARE: bolt({ d, length, head: cap|button|hex|flat|flange, drive: hex|torx|slot|none, thread }) its head stands on z = 0; nut({ d }), washer({ d }), rivet({ d }), knurl(r, length, { count, straight }), thread(r, length, { pitch }), spring(r, wire, length, turns), gear(teeth, { r, thick, hole }).\n' +
    'METHODS: .move(x, y, z) .rotate(x, y, z) about the origin .aim([x, y, z]) turns its front that way .scale(k) .mirror("x") .cut(...tools) .join(...) .common(...) .map((x, y, z) => [x, y, z]) bend it any way .fine(edge) more points before a bend (no edge longer than this) .wrap(r) lay flat print round a drum .smooth(angle) .split((normal, middle) => true) two parts for two materials .bounds() .paint(([x, y, z], [nx, ny, nz], old) => "#rrggbb" or [r, g, b]) colour point by point (blushing cheeks, dark roots, worn edges): give the part a white colour, and .fine() first where the colour changes between points. mesh(points, faces, { colors: [...] }) takes them too.\n' +
    'COPIES: ring(part, n, { r, start, spread }) round z; row(part, n, [dx, dy, dz]); group(...) keeps parts together; merge(...) makes one.\n' +
    'frame([x, y, z], [x, y, z]) names the box a script works in: several scripts with the same frame, x, y and size line up as one big model.\n' +
    'CHOICES: size("spokes", 10, { min, max, step }) is a number the user gets a slider for. rand(a, b), pick([...]), chance(p) follow the seed: use them for what may differ, so shuffling gives a new design.\n' +
    'FINISH each part with add(part, "Name", material): a name like "brushed titanium", "carbon-twill", "aged brass", "anodised aluminium", "black rubber", a colour, or { preset, metal_finish, color, material: {...} } as set_material takes, with lengths in script units. log(...) reports back.\n' +
    'Make it finished without being asked: bevel every edge, a second metal and one accent colour, markings (sizes, a made-up maker, engraved or printed), bolts, valves and other small hardware, a finished back, something to stand on. Then set_studio and render_views to see it from all sides, and check_finish before you call it done.',
  input: {
    code: z.string().max(200000).optional().describe('The script. Needed the first time; leave it out with id to build again with other sizes or another seed.'),
    id: z.string().optional().describe('A group this tool made: replaces its parts and keeps its place, scale and turn.'),
    name: z.string().max(80).optional(),
    sizes: z.record(z.string(), z.number()).optional().describe('Values for the script\'s size() numbers.'),
    seed: z.number().int().min(0).max(1000000).optional().describe('Another seed gives other rand() and pick() results. Default 1.'),
    shuffle: z.boolean().optional().describe('true: a new seed, chosen at random.'),
    fonts: z.record(z.string(), z.string()).optional().describe('Fonts the script names in text(): { label: "Barlow Condensed 600" }, a Google Fonts family with a weight, or a font file. "default" replaces the heavy sans used when none is named.'),
    x: z.number().optional().describe('Where its middle goes on the canvas. Default: the canvas\'s middle.'),
    y: z.number().optional(),
    z: z.number().optional(),
    size: z.number().positive().optional().describe('Pixels its longer side (width or height) takes. Default: 72% of the canvas.'),
    soft_edges: z.number().min(0).optional().describe('Radius, in script units, that hard edges catch the light with in path-traced pictures. Default 0.2% of the whole; 0 for none.'),
    read: z.boolean().optional().describe('With id: return the script instead of building.')
  }
})

tool('set_studio', {
  title: 'Put it in a studio',
  description:
    'A photo studio round everything on a 3D layer, in one call: big soft lights whose edges fade out, a floor that vanishes into the dark without a horizon, a wall behind (a 2D layer under the 3D one), the right tone curve, no glow, and named cameras (Hero, Front, Side, Back angled, Top, Low, Close-up) fitted to it. ' +
    'dark: black room, long strips along the edges; best for metal, carbon, glass. light: white room, catalogue. dramatic: rims only, a silhouette. warm: low sun and a cool window. jewel: broad panels on every side, for small polished things such as watches and jewellery, black metal above all. boxes hangs your own lights. Call it again to change it or after the object changed size: it replaces its own floor, wall and cameras and nothing else. shuffle hangs the lights differently, so pictures don\'t all look alike. One undo step.',
  input: {
    kind: z.enum(['dark', 'light', 'dramatic', 'warm', 'jewel']).optional().describe('Default dark.'),
    seed: z.number().int().min(0).max(1000000).optional().describe('Another seed hangs the lights a little differently, sometimes mirrored. 0 (default) is the plain setup.'),
    shuffle: z.boolean().optional().describe('true: a seed chosen at random.'),
    accent: z.string().optional().describe('Tint one light from behind in this colour.'),
    turn: z.number().min(-360).max(360).optional().describe('Turn all the lights round the object, degrees.'),
    boxes: z
      .array(z.object({
        az: z.number().min(-360).max(360).describe('Degrees round the object: 0 behind the camera, 90 to its right, 180 behind the object.'),
        el: z.number().min(-90).max(90).describe('Degrees above the horizon.'),
        w: z.number().min(1).max(170).describe('Width, degrees.'),
        h: z.number().min(1).max(170).describe('Height, degrees.'),
        power: z.number().min(0).max(1000).describe('2 fills, 5 is a key light, 9 draws a bright edge.'),
        color: z.string().optional(),
        fade: z.number().min(0.02).max(1).optional().describe('How far in from its edges it fades out, 0.02 to 1. Default 0.6.')
      }))
      .min(1)
      .max(32)
      .optional()
      .describe('Your own soft boxes instead of the studio\'s, when a face stays dark or a reflection is in the way. A flat face shows what lies where a mirror there would point: from a camera at az 30 a face looking at az 0 shows az -30.'),
    exposure: z.number().min(-4).max(4).optional().describe('Brighter or darker than the studio\'s own, in stops.'),
    floor: z.boolean().optional().describe('Default true.'),
    wall: z.boolean().optional().describe('Default true. false leaves the background as it is.'),
    cameras: z.boolean().optional().describe('Default true.'),
    layer_id: z.string().optional().describe('The 3D layer. Default the active one.')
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

tool('render_views', {
  title: 'See it from every side',
  description:
    'Renders the 3D layer from several sides and answers with one labelled sheet: the quick way to judge a model all round before calling it done. Nothing on the canvas changes. Views fit themselves to the object. ' +
    'Default: hero, front, side, back_hero, top, close. Path traced and denoised at 40 samples; engine "standard" takes a second or two for a first look.' + JOB_NOTE,
  input: {
    views: z
      .array(z.union([z.string(), z.object({
        name: z.string().optional().describe('A label, or one of the ready-made views to start from.'),
        yaw: z.number().optional().describe('Degrees round it: 0 front, 90 its right side, 180 behind.'),
        pitch: z.number().min(-85).max(85).optional().describe('Degrees above.'),
        lens: z.number().min(8).max(400).optional().describe('Millimetres; 85 is a portrait lens, 28 wide.'),
        roll: z.number().optional(),
        at: z.string().optional().describe('An object or group, by id or name, to fill the frame with.'),
        fill: z.number().min(0.05).max(4).optional().describe('Share of the frame it takes. Default 0.84, or 0.6 with at.'),
        camera: z.string().optional().describe('A camera object\'s id.'),
        blur: z.number().min(0).max(1).optional().describe('Depth of field, path traced: how far a distant point spreads, as a share of the picture\'s height. 0 all sharp, 0.03 subtle, 0.15 a macro lens.'),
        focus: z.string().optional().describe('What is sharp with blur: an object or group, by id or name. Default the middle of what the view looks at.')
      })]))
      .min(1)
      .max(24)
      .optional()
      .describe('Names (hero, front, side, left, back, back_hero, top, low, close, or a camera\'s name) or views of your own.'),
    width: z.number().min(160).max(2560).optional().describe('Pixels each picture is wide. Default 460.'),
    samples: z.number().min(8).max(1024).optional().describe('Default 40.'),
    engine: z.enum(['path', 'standard']).optional(),
    columns: z.number().int().min(1).max(8).optional(),
    labels: z.boolean().optional().describe('Default true.'),
    file: z.string().optional().describe('Also save the sheet as this .png.'),
    layer_id: z.string().optional(),
    ...JobInput
  },
  run: async (args) => pictured(await bridge.call<Record<string, unknown>>('render_views', args.file === undefined ? args : { ...args, file: expandPath(String(args.file)) }))
})

tool('check_finish', {
  title: 'Is it finished?',
  description:
    'Looks over everything on a 3D layer the way a buyer would and answers with a checklist: a readable first view, different materials, one accent colour, markings, small hardware, a finished back, something to stand on, studio light, soft edges, triangle count. Each line that fails says what to do. ' +
    'Call it before you say an object is done, fix what makes sense for the object, and call it again. It measures; look at render_views as well.',
  input: { layer_id: z.string().optional(), triangles: z.number().positive().optional().describe('The most triangles it may have. Default 600,000.') },
  readOnly: true
})

tool('cut_panel', {
  title: 'Cut a door, hood or lid',
  description:
    'Cuts a panel out of a body along an outline: a door, hood, trunk lid, fuel flap, hatch. The outline is laid on the surface as seen from one side; only the surface facing that side is cut. The gap stays even along the surface, both edges are rounded and turned in, the panel gets real thickness and an inner side, and reflections run on across the gap. ' +
    'With hinge the panel goes in a group that turns about it: the answer gives the group, the property (rotation_x, _y or _z) and the angle that opens it fully; use update_3d_object { id: group, rotation } or keyframes on it. Put handles, glass and trim in that group so they move along. ' +
    'Works best on a surface_3d body with thickness: it can take many panels, keeps its curves, and gets a clean inner side. Outline points are canvas pixels in the body\'s own frame, as if it weren\'t turned; the coordinate along the view direction can be left out. One undo step.',
  input: {
    id: z.string().describe('The body.'),
    outline: z
      .array(z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional(), smooth: z.boolean().optional().describe('The line curves through this point instead of turning a corner.'), round: z.number().min(0).optional().describe('This corner\'s rounding, pixels.') }))
      .min(3)
      .max(400)
      .optional()
      .describe('The closed line round the panel, in order.'),
    outline_object: z.string().optional().describe('Instead of outline: a doodle or closed curve whose shape to use. It is hidden after.'),
    from: z.union([Side, z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() })]).optional().describe('The side the outline is seen from: front is toward the viewer. Or a direction toward the eye. Default front.'),
    corner: z.number().min(0).optional().describe('Rounding of the outline\'s corners, pixels. Default 0.'),
    gap: z.number().positive().optional().describe('Pixels between panel and body. Default 0.3% of the body\'s diagonal.'),
    edge: z.number().min(0).optional().describe('Rounding of the edges along the gap. Default 40% of gap.'),
    thickness: z.number().positive().optional().describe('The panel\'s thickness. Default the body\'s.'),
    lip: z.number().min(0).optional().describe('Bodies without thickness: how far the opening\'s edge turns in.'),
    bay: z.number().positive().optional().describe('Also make a closed box this deep behind the opening (a trunk, an engine bay).'),
    bay_color: z.string().optional(),
    inner_color: z.string().optional().describe('Makes the panel\'s inner side its own object in this colour.'),
    inner_finish: z.enum(FINISHES_3D).optional(),
    hinge: z
      .union([Side, z.object({ side: Side.optional(), from: z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() }).optional(), to: z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() }).optional(), open: z.number().min(1).max(180).optional() })])
      .optional()
      .describe('The side of the outline the hinge is on, or { side, open } with the degrees it opens, or { from, to } two points on a tilted axis.'),
    opened: z.number().min(0).max(180).optional().describe('Degrees it stands open now. Default shut.'),
    mirror: z.enum(['x', 'y', 'z']).optional().describe('Also cut the matching panel on the other side of the body.'),
    cell: z.number().positive().optional().describe('Size of the faces along the cut, pixels.'),
    name: z.string().optional()
  }
})

tool('check_surface', {
  title: 'Check a surface for bumps',
  description:
    'Finds bumps and dents that would show in reflections, before you render: every point is measured against the smooth patch its neighbours make. Sharp lines and edges are left out: they are the design. Returns per object whether it is smooth, the worst and typical tilt in degrees, and the worst places (x, y, z in the object\'s frame, canvas = where they show now, size and height in pixels). ' +
    'Under 0.5 degrees looks smooth. picture also shows it: zebra (stripes mirrored in the surface: they should flow evenly, a kink is a break in smoothness), curvature (red bulges, blue is hollow) or bumps (red where it is rough). curvature and bumps need one id.',
  input: {
    id: z.string().optional().describe('The object. Default every visible one.'),
    ids: z.array(z.string()).max(200).optional(),
    limit: z.number().positive().max(45).optional().describe('Degrees that count as a bump. Default 0.5.'),
    most: z.number().int().min(1).max(100).optional().describe('How many places to list per object. Default 12.'),
    picture: z.enum(['zebra', 'curvature', 'bumps']).optional(),
    max_size: z.number().int().min(64).max(2048).optional()
  },
  readOnly: true,
  run: async (args) => {
    const { picture, ...rest } = await bridge.call<Record<string, unknown> & { picture?: string }>('check_surface', args)
    const note = { type: 'text' as const, text: JSON.stringify(rest) }
    return { content: picture ? [{ type: 'image' as const, data: picture, mimeType: 'image/png' }, note] : [note] }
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
    pivot: z
      .object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() })
      .nullable()
      .optional()
      .describe(
        'Moves the point it turns and scales about to here (canvas pixels, the same frame as x, y, z; missing axes keep the pivot\'s), without moving it on the canvas. ' +
          'Different from x, y, z, which move the object (an object\'s x, y, z stay its middle; a group\'s are its pivot, so they become this point). null: back to the middle.'
      ),
    curve: z
      .object({ points: z.array(CurvePoint).min(2).max(400), closed: z.boolean().optional() })
      .optional()
      .describe('Objects from add_curve only: new curve points (canvas pixels); the object is rebuilt along them.'),
    geometry: GeometryFlag
  }
})

tool('remove_3d_object', {
  title: 'Remove 3D object',
  description: 'Deletes a 3D object, a group with everything in it (ungroup_3d keeps the contents), a light, or a camera object.',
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
  shadows: z.boolean().optional().describe('Casts shadows (default true). An area light\'s shadow is soft, with an edge as wide as the panel: blurred in the quick view, exact in high-quality and path-traced renders.'),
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

const Point3 = z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() })

const View3D = {
  yaw: z.number().optional().describe('Degrees the camera circles around the point it looks at; positive moves it to the right.'),
  pitch: z.number().min(-85).max(85).optional().describe('Degrees the camera rises (positive looks down on the scene).'),
  zoom: z.number().min(0.05).max(20).optional().describe('2 is twice as close. Default 1.'),
  pan_x: z.number().optional().describe('Where the camera looks, pixels right of the canvas middle. Default 0.'),
  pan_y: z.number().optional().describe('Pixels below the canvas middle. Default 0.'),
  pan_z: z.number().optional().describe('Depth of the point the camera looks at, pixels toward the viewer. Default 0 (the canvas plane).'),
  lens: z.number().min(8).max(2000).optional().describe('Millimetres on full-frame film. The canvas plane stays framed the same: 16-24 exaggerates depth, 85-200 flattens it, 1000+ is close to orthographic. Default 48.'),
  roll: z.number().optional().describe('Degrees the picture turns clockwise around the view direction. Default 0.'),
  position: Point3.optional().describe('Puts the camera here (canvas pixels, z toward the viewer; the flat view sits about 1.2 canvas heights in front). Applied after the angles.'),
  target: Point3.optional().describe('With position: the point it looks at. Default: what it looks at now.'),
  reset: z.boolean().optional().describe('Go back to the flat view first.')
}

tool('set_3d_view', {
  title: 'Set 3D view',
  description:
    'Moves the camera of the active 3D layer: its own view, or the camera object it renders through (camera switches). The flat view (all defaults) lines the canvas plane up with the canvas, so x and y of objects are canvas pixels; turning or moving the camera changes what is seen without moving objects. ' +
    'To cut between cameras on the timeline, keyframe "camera" with animate_layer (values are the cameras\' shot numbers, 0 the layer\'s own view). Returns the view in force, with camera when a camera object is active.',
  input: {
    camera: z.string().nullable().optional().describe('Render through this camera object (id from add_3d_camera), or "none" / null for the layer\'s own view. The other fields then move that camera.'),
    ...View3D
  }
})

tool('add_3d_camera', {
  title: 'Add 3D camera',
  description:
    'Adds a camera object to the active 3D layer: a named view it can render through, saved in the file, undoable and switchable on the timeline. It starts as a copy of the view shown now; the fields change it (position and target place and aim it). ' +
    'It shows in render_3d and every export once active. Returns its id, shot number (the value the timeline\'s "camera" channel uses), view, position and target.',
  input: {
    name: z.string().max(80).optional(),
    active: z.boolean().optional().describe('Render through it right away. Default false.'),
    ...View3D
  }
})

tool('update_3d_camera', {
  title: 'Update 3D camera',
  description: 'Moves, aims, renames or switches to a camera object from add_3d_camera. remove_3d_object deletes it. Returns the camera.',
  input: {
    id: z.string(),
    name: z.string().max(80).optional(),
    active: z.boolean().optional().describe('true renders through it; false goes back to the layer\'s own view (when it was the active one).'),
    ...View3D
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
    'Sets how the active 3D layer is rendered. "high" averages many passes for soft shadows between parts, contact shading where parts meet, a soft shadow on the canvas and a glow around bright parts; "standard" is one fast pass with none of that; "path" traces real light bounces: glass refracts, metal reflects the other parts, light bleeds between parts and shadows soften by the light\'s true size. A path-traced layer refines on the canvas (in about a second on a card with ray tracing, many times slower elsewhere); get_canvas_image and saves wait for the finished picture. Animation frames of a path-traced layer use the high-quality passes. New 3D layers start in high. Returns the settings in force.',
  input: {
    quality: z.enum(['standard', 'high', 'path']).optional(),
    samples: z
      .number()
      .int()
      .min(8)
      .max(4096)
      .optional()
      .describe('high: passes averaged together, up to 256 (default 48). path: samples per pixel (default 256 when switching to path; 512 to 1024 for glass and a final picture). More is smoother and slower.'),
    bounces: z.number().int().min(1).max(16).optional().describe('path: how many times light may bounce. Default 6; glass inside glass wants 8 or more.'),
    denoise: z.boolean().optional().describe('path: smooth the remaining grain once the last sample is in. Default true.'),
    contact: z.number().min(0).max(1).optional().describe('How much parts darken where they sit close together. Default 0.85.'),
    softness: z.number().min(0).max(30).optional().describe('Softness of shadow edges, as the apparent size of the light in degrees. Default 7.'),
    shadow: z.number().min(0).max(1).optional().describe('How dark the shadows parts cast on each other are. Default 0.9.'),
    bloom: z.number().min(0).max(3).optional().describe('Strength of the halo around glowing and very bright parts. 0 turns it off. Default 0.7.'),
    bloom_radius: z.number().min(0).max(1).optional().describe('How far the halo spreads. Default 0.55.'),
    view: z
      .enum(['neutral', 'agx', 'agx-contrast', 'standard'])
      .optional()
      .describe('How light becomes screen color (the view transform), in both qualities. neutral (default) keeps picked colors true; agx is filmic and keeps very bright parts from clipping to white; agx-contrast is agx with deeper darks, for dark product pictures; standard applies no curve, so light above white clips.'),
    exposure: z.number().min(-4).max(4).optional().describe('Exposure in stops on top of the lighting preset, in both qualities. 1 doubles the light, -1 halves it. Default 0.')
  }
})


const TextureLayerInput = z
  .object({
    kind: z.enum(['noise', 'voronoi', 'wave', 'brick', 'checker', 'scratches']),
    channel: z.enum(['color', 'roughness', 'metalness', 'bump']).optional().describe('What the pattern drives. Default color.'),
    scale: z.number().min(1).max(256).optional().describe('How many times the pattern repeats across the object. Default 4.'),
    detail: z.number().min(0).max(8).optional().describe('noise: octaves of finer detail; wave: how much the bands wobble; voronoi: 0 cells, 1 cracks/veins.'),
    colors: z
      .array(z.union([z.string(), z.object({ at: z.number().min(0).max(1).optional(), color: z.string() })]))
      .min(2)
      .optional()
      .describe('color channel: the ramp the pattern maps onto. Default: darker to lighter of the object\'s colour.'),
    low: z.number().min(0).max(1).optional().describe('roughness/metalness: the value where the pattern is dark.'),
    high: z.number().min(0).max(1).optional().describe('roughness/metalness: the value where the pattern is light.'),
    strength: z.number().min(0).max(1).optional().describe('How strongly the layer shows: colour mix, or bump depth.'),
    angle: z.number().min(-360).max(360).optional().describe('Turns wave, brick and scratches, degrees.'),
    seed: z.number().min(0).optional()
  })
  .describe('A procedural texture layer, tiling over the object.')

const GraphNodesInput = z
      .array(
        z
          .object({
            id: z.string().optional().describe('Name links use (no "/"). Default: type + number.'),
            type: z.enum(['value', 'color', 'gradient', 'image', 'noise', 'voronoi', 'wave', 'checker', 'brick', 'scratches', 'edges', 'cavities', 'occlusion', 'surface_noise', 'position', 'ramp', 'mix', 'math', 'map_range', 'invert', 'warp', 'blur', 'reroute', 'group', 'group_input', 'group_output', 'output']),
            x: z.number().optional().describe('Where it sits in the node editor, px.'),
            y: z.number().optional(),
            params: z
              .record(z.string(), z.unknown())
              .optional()
              .describe(
                'Settings by node: value {value}; color {color}; gradient {mode linear|radial, angle}; image {file: path to a PNG/JPEG/WebP/SVG, or picture: an id from an earlier answer; repeat}; edges and cavities {amount} (from the object\'s shape: worn edges, dirty creases); occlusion (1 open, darker where tucked in); surface_noise {scale, seed} (3D noise over the object, no UV seams); noise {scale, detail 1-8, seed}; voronoi {scale, mode cells|cracks|random (one random value per cell: chips that each take one colour through a ramp), seed}; position {axis x|y|z} (0-1 across the object\'s bounds: x left to right, y bottom to top, z back to front); wave {scale, angle, distortion, seed}; checker {scale, angle}; brick {scale, mortar, seed}; scratches {scale, angle, seed}; ramp {stops: [colour or {at, color}]}; mix {mode mix|multiply|screen|overlay|add|subtract|darken|lighten, fac, a, b}; math {op add|subtract|multiply|divide|power|min|max|difference|step, a, b, clamp on|off}; map_range {from_min, from_max, to_min, to_max}; invert; warp {amount 0-1}; blur {radius px of 1024}; reroute (a dot passing a value or colour on, input in); group {group: a group id from groups} (its inputs are named by the group\'s group_input nodes); group_input {name, kind value|color, value, color} and group_output (inside groups only); output {strength: bump depth}; its inputs: color, roughness, metalness, bump (shaded relief), height (0-1, what material.displacement raises; without it bump is used), clearcoat, emission (a colour the surface gives off, black for none), opacity (0 clear to 1 solid). A setting named like an input is used when nothing is linked there.'
              )
          })
          .strict()
      )
      .min(1)
      .max(64)

const GraphLinksInput = z
      .array(
        z
          .object({
            from: z.string().describe('The node whose result goes in.'),
            to: z.string(),
            input: z
              .string()
              .optional()
              .describe('The input on `to`: ramp fac; mix fac, a, b; math a, b; map_range/invert/blur value; warp value, by; reroute in; group the names of its group_input nodes; group_output value; output color, roughness, metalness, bump, height, clearcoat, emission, opacity. May be left out when the node has one input.')
          })
          .strict()
      )
      .optional()

const GraphFramesInput = z
  .array(
    z
      .object({
        id: z.string().optional(),
        label: z.string().optional(),
        nodes: z.array(z.string()).describe('Ids of the nodes inside; a node sits in one frame at most.')
      })
      .strict()
  )
  .max(24)
  .optional()
  .describe('Labelled boxes around nodes in the editor; they bake nothing.')

const NodeGraphInput = z
  .object({
    nodes: GraphNodesInput,
    links: GraphLinksInput,
    frames: GraphFramesInput,
    groups: z
      .array(
        z
          .object({
            id: z.string().optional().describe('What group nodes name in params.group.'),
            name: z.string().optional(),
            nodes: GraphNodesInput.describe('The group\'s own nodes: group_input nodes for its inputs, exactly one group_output for what it gives, no output node.'),
            links: GraphLinksInput,
            frames: GraphFramesInput
          })
          .strict()
      )
      .max(16)
      .optional()
      .describe('Node groups: graphs used as one node (type group). A group may hold other groups but never itself.')
  })
  .describe(
    'A node graph, like Blender\'s shader nodes, worked out per pixel over the object, so it stays sharp at any zoom (replaces textures). Values are 0-1, colours sRGB; a value into a colour input becomes grey, a colour into a value input its brightness. Needs exactly one output node; its empty inputs keep the material\'s own settings. Library materials veined-marble, terrazzo and leather are node graphs to start from.'
  )

const MaterialInput = z
  .object({
    roughness: z.number().min(0).max(1).optional(),
    metalness: z.number().min(0).max(1).optional(),
    clearcoat: z.number().min(0).max(1).optional().describe('A clear lacquer layer on top, like car paint.'),
    clearcoatRoughness: z.number().min(0).max(1).optional(),
    sheen: z.number().min(0).max(1).optional().describe('Soft fabric glow at grazing angles (velvet, felt).'),
    sheenRoughness: z.number().min(0).max(1).optional(),
    sheenColor: z.string().optional(),
    transmission: z.number().min(0).max(1).optional().describe('How much light passes through: 1 is glass. Real refraction when path traced.'),
    ior: z.number().min(1).max(2.333).optional().describe('Index of refraction: water 1.33, glass 1.5, diamond 2.33.'),
    thickness: z.number().min(0).max(4000).optional().describe('How thick a see-through object is, in pixels at its size now, for refraction and tint; scaling the object scales it. Default: the object\'s own size.'),
    attenuationColor: z.string().optional().describe('The colour light turns as it travels through a see-through object (tinted glass, liquids).'),
    attenuationDistance: z.number().min(1).max(100000).optional().describe('How far light travels inside before it is fully tinted, in pixels at the object\'s size now. Scaling the object (or its group, or keyframed size) scales it too, so the glass tints the same.'),
    sizeRef: z.number().positive().optional().describe('Filled in by the app: the size thickness and attenuationDistance were given at. Leave it out; it may come back in answers.'),
    iridescence: z.number().min(0).max(1).optional().describe('Thin-film rainbow, like soap bubbles and oil.'),
    iridescenceIOR: z.number().min(1).max(2.333).optional(),
    anisotropy: z.number().min(0).max(1).optional().describe('Stretched highlights, like brushed metal.'),
    anisotropyRotation: z.number().optional().describe('Direction of the stretch, degrees.'),
    specular: z.number().min(0).max(1).optional().describe('Strength of the reflection on non-metals.'),
    specularColor: z.string().optional(),
    subsurface: z.number().min(0).max(1).optional().describe('Light that goes in, scatters and comes out elsewhere: wax, jade, skin, milk, soap. Path tracing scatters it for real inside the object (a closed shape); the quick view softens the shading and lets light glow through from behind.'),
    subsurfaceRadius: z.number().min(0.1).max(100000).optional().describe('How far light goes inside before it scatters, pixels at the object\'s size now (scales with it). Small (2-6) for skin and milk, larger (10-30) for wax and soap.'),
    subsurfaceColor: z.string().optional().describe('The colour light turns deep inside (skin: a red). Default: the object\'s colour.'),
    edge: z.number().min(0).max(1000).optional().describe('Soft edges: hard edges catch a thin line of light as if rounded by this radius, pixels at the object\'s size now, with no extra triangles. 0.3-1% of the object\'s size makes machined parts look real. Path traced pictures only.'),
    craft: z
      .object({
        kind: z.enum(['plain', 'brushed', 'turned', 'blasted', 'cast', 'hammered', 'twill', 'plain-weave', 'satin-weave', 'unidirectional', 'forged']).optional().describe('brushed: straight lines; turned: rings from a lathe; blasted: even fine grain; cast: soft lumps; hammered: dents; twill, plain-weave, satin-weave, unidirectional and forged: carbon fibre. plain: only heat, tarnish or scratches.'),
        axis: z.enum(['x', 'y', 'z']).optional().describe('The object\'s own axis: brushed lines run along it, turned rings around it, heat colours spread along it. Default: x for brushed, the standing axis or z for turned.'),
        size: z.number().min(0.01).max(100000).optional().describe('Line spacing, dent width or thread width, pixels at the object\'s size now. Default: fits the object.'),
        depth: z.number().min(0).max(1).optional().describe('How strong the marks are.'),
        angle: z.number().min(-360).max(360).optional().describe('Turns brushed lines and cloth, degrees. 45 lays carbon on the bias.'),
        uv: z.number().min(0).optional().describe('Cloth only: follow the model\'s texture layout, one unit of it being this many pixels. 0: laid flat on each side of the object.'),
        heat: z.number().min(0).max(1).optional().describe('Heat colours along the axis (straw, bronze, purple, blue): exhausts, welds, screws.'),
        tarnish: z.number().min(0).max(1).optional().describe('Patina, rust or dirt over the metal, in patches.'),
        tarnishColor: z.string().optional(),
        scratches: z.number().min(0).max(1).optional().describe('Fine scratches and handling marks.'),
        seed: z.number().min(0).max(10000).optional().describe('Another number moves every mark, so two parts never look the same.')
      })
      .strict()
      .nullable()
      .optional()
      .describe('How the surface was worked. Computed at each point, so it stays sharp at any distance, never repeats and needs no texture layout. Give anisotropy (0.35-0.6) with brushed, turned and carbon for their stretched highlights. null takes it off.'),
    textures: z.array(TextureLayerInput).max(8).optional(),
    displacement: z
      .object({
        amount: z.number().positive().max(100000).optional().describe('Height in pixels from the lowest to the highest point, at the object\'s size now (it scales with the object). Try 1-3% of the object\'s width: brick joints 6-12 on a 500 px wall. Needed the first time.'),
        mid: z.number().min(0).max(1).optional().describe('The height that stays where the surface was: 0 only pushes out, 1 only pushes in. Default 0.5.'),
        detail: z.number().min(0.1).max(1000).optional().describe('Size of the raised faces in canvas pixels; smaller is finer and slower. Default: chosen for the view.'),
        weld: z.boolean().optional().describe('Join the surface at sharp edges and seams so no cracks open (default true).')
      })
      .strict()
      .nullable()
      .optional()
      .describe('Raises the surface for real by the material\'s own relief (bump textures, a graph\'s height or bump, painted height), so outlines, shadows and exports change. Use it for bricks, tiles, stone or treads seen close or side on; bump alone is enough for fine grain. It does nothing without relief. null takes it off.'),
    nodes: NodeGraphInput.nullable().optional().describe('A node graph; null takes it off.')
  })
  .strict()
  .describe('Physical settings on top of the finish.')

tool('set_material', {
  title: 'Set 3D material',
  description:
    'Puts a material on 3D objects: a library preset (gold, silver, bronze, copper, chrome, brushed-steel, satin-metal, clear-glass, frosted-glass, tinted-glass, ceramic, car-paint, soft-plastic, glossy-plastic, clay, rubber, pearl, velvet, wax, jade, skin, soap, milk, marble, wood, concrete, worn-metal, rust, veined-marble, terrazzo, leather; carbon-twill, carbon-twill-45, carbon-plain, carbon-satin, carbon-ud, carbon-forged, carbon-dry, aramid-twill; any of 129 metals and alloys such as titanium, stainless-304, aluminium-6061, brass, tin-bronze, rose-gold, inconel, blued-steel, black-pvd, each in any metal_finish; save_material { list: true } names them all; or one saved with save_material), and/or a finish, a colour and physical settings with procedural textures or a node graph (material.nodes). describe makes one from words ("dark brushed steel", "worn blue paint", "frosted green glass", "very glossy white ceramic"); the answer says which words it understood and which it ignored. photo (a file) or photo_layer (a 2D layer) makes one from a picture of a surface: a seamless tile, its own lighting taken out, with relief and roughness from its detail; give describe too for the rest (metal, gloss). Groups count for every object in them. Glass, metal and textures look their best path traced (set_3d_render { quality: "path" } or render_3d { engine: "path" }). Returns each object\'s look.',
  input: {
    ids: z.array(z.string()).min(1).describe('Objects or groups.'),
    preset: z.string().optional().describe('A library material: its finish, colour and settings replace the object\'s. A metal and a finish can be named together: "brushed titanium", "aged brass", "titanium-anodised".'),
    metal_finish: z.enum(METAL_FINISHES_3D).optional().describe('With a metal as preset: how it is finished. anodised, painted and powder-coated take color.'),
    finish: z.enum(FINISHES_3D).optional(),
    color: z.string().optional(),
    material: MaterialInput.nullable().optional().describe('Physical settings on top of the finish; null removes them.'),
    describe: z.string().min(1).max(300).optional().describe('The material in words: a material noun (steel, glass, marble, wood, leather, paint, plastic…), colours (with dark, light, pale…) and describing words (glossy, matte, rough, brushed, worn, pearlescent, translucent, frosted, bumpy…; very, slightly and not scale them). Like a preset, it replaces the object\'s material.'),
    photo: z.string().optional().describe('A picture file of a surface (PNG, JPEG) to make the material from. Only a file the user gave.'),
    photo_layer: z.string().optional().describe('Or a 2D layer (id or name) holding the picture.'),
    photo_repeat: z.number().int().min(1).max(64).optional().describe('How many times the photo repeats across the object (default 2).'),
    photo_flatten: z.number().min(0).max(1).optional().describe('How much of the photo\'s own lighting to take out (default 1).'),
    photo_bump: z.number().min(0).max(1).optional().describe('Relief height from the photo (default 0.35).'),
    merge: z.boolean().optional().describe('Keep the object\'s other settings and change only those given (default true); false starts from the finish.')
  },
  run: async (args) => text(await bridge.call('set_material', { ...args, ...(args.photo !== undefined ? { photo: expandPath(String(args.photo)) } : {}) }))
})

tool('save_material', {
  title: 'Save 3D material',
  description:
    'Saves a material to the user\'s library, from an object\'s look (id) or from the fields given, so set_material { preset } can use it in any picture. list: true instead lists the whole library, built-in and saved.',
  input: {
    name: z.string().min(1).max(60).optional().describe('Its name; saving under an existing name replaces it.'),
    id: z.string().optional().describe('Take the look from this object.'),
    preset: z.string().optional(),
    finish: z.enum(FINISHES_3D).optional(),
    color: z.string().optional(),
    material: MaterialInput.optional(),
    list: z.boolean().optional().describe('List the library instead of saving.')
  }
})

tool('power_3d', {
  title: '3D power',
  description:
    'How much of the computer 3D work may use. Without mode it only reads: the mode, the hardware, the limits in force and the video memory in use. gentle: other programs come first, renders take longest. balanced (default): the desktop stays smooth. full: fastest, and other programs may stutter. Read it before a heavy render or large textures; change the mode only when the user asks. Kept between launches; not an undo step.',
  input: {
    mode: z.enum(['gentle', 'balanced', 'full']).optional().describe('The mode to switch to. Leave it out to only read.')
  }
})

const LookInput = z
  .object({ preset: z.string().optional(), metal_finish: z.enum(METAL_FINISHES_3D).optional(), finish: z.enum(FINISHES_3D).optional(), color: z.string().optional(), material: MaterialInput.nullable().optional() })
  .describe('A look, as set_material takes it.')

tool('render_3d', {
  title: 'Render 3D',
  description:
    'Renders a 3D layer to new 2D layers above it: the finished picture (beauty) and any passes, for one look or a batch of variants (gold/silver/bronze from one call). Path tracing (engine "path") gives real glass, reflections between parts and soft light; it takes a second or two at 1024 px on a card with ray tracing, much longer elsewhere (the answer\'s tracer says which engine ran). Passes: beauty, alpha (white matte), depth (near white), normal, id and material (flat colours, with a legend), shadow (the shadow on the canvas alone), ao (path-traced ambient occlusion), mask:<object or group id>. The 3D layer itself is unchanged; variant looks are put back afterwards. folder also saves each as <variant>-<pass>.png. If textures or raised detail had to shrink to fit the computer\'s limits, the answer\'s reduced says what and by how much; power_3d changes the limits.' + JOB_NOTE,
  input: {
    layer_id: z.string().optional().describe('The 3D layer. Default: the active one.'),
    engine: z.enum(['standard', 'high', 'path']).optional().describe('Default: the layer\'s own quality.'),
    samples: z.number().int().min(8).max(4096).optional().describe('path: samples per pixel (default 256); high: passes (default 48).'),
    bounces: z.number().int().min(1).max(16).optional(),
    denoise: z.boolean().optional(),
    denoiser: z.enum(['auto', 'oidn', 'built-in']).optional().describe('path, with the native core: auto (Open Image Denoise when installed; best on opaque surfaces and fastest) or built-in (smoother through glass). The answer\'s denoise says which ran.'),
    passes: z.array(z.string()).max(12).optional().describe('Default ["beauty"].'),
    region: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional().describe('Render only this part of the canvas, in canvas pixels; the rest stays clear.'),
    variants: z
      .array(z.object({ name: z.string().min(1).max(60), set: z.record(z.string(), LookInput).describe('Object or group id (or "*" for all) to the look it takes in this variant.') }))
      .max(24)
      .optional()
      .describe('Render once per variant. Layers are named "<variant> · <pass>"; all but the first variant start hidden.'),
    folder: z.string().optional().describe('Also write each picture as a PNG here. Only when the user asks for files.'),
    layers: z.boolean().optional().describe('Add the pictures as layers (default true). false with folder only writes files.'),
    time: z.number().min(0).optional().describe('Render the scene as it stands at this time on the timeline (its keyframes, a baked simulation say). Default: as it rests.'),
    ...JobInput
  },
  run: async (args) => text(await bridge.call('render_3d', { ...args, ...(args.folder !== undefined ? { folder: expandPath(String(args.folder)) } : {}) }))
})

tool('import_3d', {
  title: 'Import 3D model',
  description:
    'Opens a 3D model file on the active 3D layer (or a new one): glTF/GLB (Draco and meshopt too), OBJ (with its .mtl and textures beside it), STL, PLY, FBX, 3MF and USD/USDZ; .blend, Alembic (.abc), Collada (.dae) and X3D through Blender when it is installed. Each part becomes an ordinary 3D object (shape "mesh") with a physical material read from the model, so set_material, modifiers, keyframes and render_3d work on it; a model of several parts comes in as one group named after the file. A character with a skeleton (GLB, glTF, FBX) comes in as a rig: its bones and weights work with rig_3d, its animations become actions for clips_3d (add a strip to play one), and morph targets become shape keys. The answer says what was left out. One undo step.' + JOB_NOTE,
  input: {
    path: z.string().describe('The model file.'),
    x: z.number().optional().describe('Centre, canvas pixels. Default the middle of the view.'),
    y: z.number().optional(),
    z: z.number().optional(),
    size: z.number().positive().optional().describe('Longest side in pixels. Default 60% of the canvas\'s shorter side.'),
    scale: z.number().positive().optional().describe('Pixels per model unit instead of size (glTF units are metres; sxpaint exports at 100 px to the metre).'),
    merge: z.boolean().optional().describe('Merge parts that look alike into one object (default: only past 96 parts).'),
    color: z.string().optional().describe('Replace every part\'s colour.'),
    finish: z.enum(FINISHES_3D).optional().describe('Replace every part\'s finish and material.'),
    ...JobInput
  },
  run: async (args) => text(await bridge.call('import_3d', { ...args, path: expandPath(String(args.path)) }))
})

tool('export_3d', {
  title: 'Export 3D model',
  description:
    'Writes a 3D layer (or some of its objects) as a model file: .glb/.gltf (compress "meshopt" for the web, "draco" through Blender; webp: true for WebP textures), .stl and .3mf for 3D printing (in millimetres, standing on the bed, longest side size_mm, default 100), .obj (with a .mtl beside it), .ply (with colours), .usdz (AR on iPhone), and .fbx, .blend, .abc and .usdc through Blender when it is installed. Other formats are at 100 px to the metre. A rigged character goes out with its skeleton in .glb, .gltf, .fbx and .blend: bones, skin weights, shape keys, and every action plus the timeline as animations (IK worked out), in its bind pose, standing on the origin with a root bone; the answer lists the bones and animations. For Unreal or Unity prefer .glb (it keeps metal, roughness, glass and clear coat, which FBX can\'t hold). Only when the user asks for a file.' + JOB_NOTE,
  input: {
    path: z.string().describe('Where to write; the extension picks the format unless format is given.'),
    format: z.enum(['glb', 'gltf', 'stl', 'obj', 'ply', '3mf', 'usdz', 'fbx', 'blend', 'abc', 'usdc']).optional(),
    layer_id: z.string().optional().describe('The 3D layer. Default: the active one.'),
    objects: z.array(z.string()).optional().describe('Objects or groups to write. Default everything shown.'),
    compress: z.enum(['none', 'meshopt', 'draco']).optional().describe('GLB only.'),
    webp: z.boolean().optional().describe('GLB only: textures as WebP.'),
    copies: z.enum(['instances', 'meshes']).optional().describe('GLB and glTF: what geometry nodes put in many places is one mesh with a list of places (instances, the default: small and fast, read by three.js, Babylon, Unity, Unreal and Blender), or written out copy by copy (meshes) for viewers that can\'t read EXT_mesh_gpu_instancing. Other formats always get meshes.'),
    size_mm: z.number().positive().optional().describe('Longest side in millimetres (STL/3MF, or any format to write in mm).'),
    units_per_pixel: z.number().positive().optional().describe('Model units per canvas pixel instead of 0.01 (metres).'),
    lods: z.union([z.number().int().min(1).max(7), z.array(z.number())]).optional().describe('Also writes lighter files beside it for far away, name_LOD1, name_LOD2 …: how many (each half the one before), or their shares of the triangles, e.g. [0.5, 0.25, 0.1]. In Unreal, attach them to the skeletal mesh with Import LOD (use .glb).'),
    skeleton: z.union([
      z.boolean(),
      z.object({
        animations: z.union([z.boolean(), z.array(z.string())]).optional().describe('Actions to write by name ("Timeline" is the timeline, "Pose" the pose it stands in); true for all (default), false for none.'),
        fps: z.number().min(1).max(120).optional().describe('Animation frames a second. Default 30.'),
        bone_names: z.enum(['sxpaint', 'unreal']).optional().describe('unreal names a biped\'s bones as the Unreal mannequin does (pelvis, upperarm_l, thumb_01_l), so its animations retarget by themselves.'),
        root_bone: z.boolean().optional().describe('A bone called root on the ground above the rest. Default true.'),
        origin: z.enum(['ground', 'canvas']).optional().describe('The model\'s origin: under the character (default) or the canvas centre.'),
        combine: z.boolean().optional().describe('glb, gltf: all parts as one mesh with a material slot each, so an engine makes one skeletal mesh (default true). false keeps a mesh per part.')
      })
    ]).optional().describe('Rigged characters: on by default. false writes plain meshes posed as they look now.'),
    ...JobInput
  },
  run: async (args) => text(await bridge.call('export_3d', { ...args, path: expandPath(String(args.path)) }))
})

const PaintMaskSpec = z.union([
  z.enum(['painted', 'full', 'edges', 'cavities', 'occlusion']),
  z.object({
    kind: z.enum(['painted', 'full', 'edges', 'cavities', 'occlusion']).optional(),
    amount: z.number().min(0).max(1).optional().describe('Edges, cavities, occlusion: how much of the surface it reaches. Default 0.5.'),
    sharpness: z.number().min(0).max(1).optional().describe('0 a soft falloff, 1 a hard one. Default 0.5.'),
    noise: z.number().min(0).max(1).optional().describe('Breaks the mask into patches: 0 none, 1 almost nothing left.'),
    noise_scale: z.number().min(0.5).max(200).optional().describe('Patches across the object. Default 8.'),
    seed: z.number().int().min(0).max(99999).optional().describe('Which noise pattern; change it for a different break-up.'),
    invert: z.boolean().optional()
  })
])

const PaintLayerSpec = z.object({
  id: z.string().optional().describe('update: the layer to change (or give its name).'),
  name: z.string().max(60).optional(),
  visible: z.boolean().optional(),
  opacity: z.number().min(0).max(1).optional(),
  blend: z.enum(['normal', 'multiply', 'screen', 'overlay', 'add']).optional().describe('How its colour mixes with what is under it. Default normal.'),
  color: Color.nullable().optional().describe('A flat colour; null removes it.'),
  stroke_colors: z.boolean().optional().describe('Without a flat colour, paint each stroke\'s own colour. Default: on for a layer that sets nothing else, off for one that only changes roughness, metalness or height (so dents and gloss strokes leave the colour alone).'),
  roughness: z.number().min(0).max(1).nullable().optional(),
  metalness: z.number().min(0).max(1).nullable().optional(),
  height: z.number().min(-1).max(1).nullable().optional().describe('Raises (above 0) or sinks (below 0) the surface where the layer is: scratches, dents, embossing.'),
  mask: PaintMaskSpec.optional().describe('Where it applies: painted (where strokes put it, the default for stroke layers), full (everywhere), edges (worn corners), cavities (dirt in creases), occlusion (shade where little light reaches).')
})

const TilesInput = z
  .union([z.literal(1), z.literal(4), z.literal(9), z.literal(16)])
  .optional()
  .describe('Spread the model over 1 (default), 4, 9 or 16 textures of that size: 4 is twice as sharp, 16 four times, with 4 and 16 times the memory. Use it for large models seen close.')

tool('unwrap_uv', {
  title: 'Unwrap 3D object UVs',
  description:
    'Gives a 3D object its own non-overlapping UV layout (xatlas), so it can be painted and baked: the object becomes a model (shape mesh, modifiers applied) and its look (colour pictures, gradients, patterns, roughness textures, paint) is carried over as pictures on the new layout. A model whose own UVs already fit is kept unless force. paint_3d unwraps on its own when needed. Returns islands (charts), how much of the texture they fill, and what was kept or dropped.',
  input: {
    id: z.string().describe('The object.'),
    size: z.number().min(256).max(4096).optional().describe('Texture size the layout is packed for: 256, 512, 1024 (default), 2048 or 4096. With tiles, the size of each tile.'),
    tiles: TilesInput,
    force: z.boolean().optional().describe('Unwrap again even when the model\'s own UVs would do.')
  }
})

tool('paint_3d', {
  title: 'Paint on a 3D object',
  description:
    'Paints a 3D object like Substance Painter: paint layers (bottom to top) each put down colour, roughness, metalness and height where their mask says. A mask is hand-painted strokes, or comes from the shape: edges (worn corners), cavities (dirt in creases), occlusion; noise breaks it up. strokes are drawn with sxpaint\'s 2D brushes in canvas pixels, as draw_brush_stroke takes them, and projected onto the model where it shows on the canvas: they land on the surface under them and not on what is hidden. On a generated mask, strokes add to it. The object is unwrapped first if it needs to be. One call is one undo step. Returns the layers and, after strokes, how much of the surface the painted layer covers. bake_3d merges the paint into the model for export.',
  input: {
    id: z.string().describe('The object.'),
    add: z.array(PaintLayerSpec).max(16).optional().describe('New layers, on top. A layer with no mask set covers everything (mask full), unless this call\'s strokes go on it: then it holds just the strokes (mask painted).'),
    update: z.array(PaintLayerSpec).max(16).optional().describe('Changes to layers picked by id or name.'),
    remove: z.array(z.string()).optional().describe('Layers to delete, by id or name.'),
    order: z.array(z.string()).optional().describe('Layer ids or names, bottom to top.'),
    clear: z.array(z.string()).optional().describe('Layers whose painted strokes are wiped.'),
    strokes: z
      .array(
        z.object({
          points: z.array(z.array(z.number()).min(2).max(3)).min(1).describe('[[x,y], [x,y,pressure], …] in canvas pixels.'),
          brush: z.enum(BRUSH_KINDS).optional(),
          color: Color.optional(),
          size: z.number().min(0.5).max(800).optional(),
          opacity: z.number().min(0).max(1).optional(),
          erase: z.boolean().optional().describe('Take paint away from the layer instead.')
        })
      )
      .max(200)
      .optional(),
    target: z.string().optional().describe('The layer strokes go on (id or name). Default: the top stroke layer, or a new "Paint" layer.'),
    brush: z.enum(BRUSH_KINDS).optional(),
    color: Color.optional().describe('Default stroke colour. Default the user\'s current colour.'),
    size: z.number().min(0.5).max(800).optional().describe('Default brush diameter in canvas pixels. Default 24.'),
    opacity: z.number().min(0).max(1).optional(),
    smooth: z.boolean().optional(),
    taper: z.boolean().optional(),
    texture_size: z.number().min(256).max(4096).optional().describe('The paint texture size: 256 to 4096. Default 1024. With tiles, the size of each tile.'),
    tiles: TilesInput,
    unwrap: z.boolean().optional().describe('Unwrap the object again first.'),
    label: z.string().optional()
  }
})

tool('bake_3d', {
  title: 'Bake 3D paint and maps',
  description:
    'Bakes a 3D object\'s paint layers into its model\'s own pictures (colour, roughness-metal, and a normal map from height), so it exports as a textured model (export_3d) and renders anywhere the same. occlusion also bakes ambient occlusion (the glTF occlusion map). folder saves the maps as PNG files too: color, orm, roughness, metalness, normal, height, occlusion, curvature. One undo step.',
  input: {
    id: z.string().describe('The object.'),
    occlusion: z.boolean().optional().describe('Bake ambient occlusion too. Default false.'),
    rays: z.number().min(16).max(512).optional().describe('Occlusion quality: directions sampled. Default 96.'),
    neighbours: z.boolean().optional().describe('Other visible objects on the layer shade the occlusion too: contact shadows where parts touch or sit on each other. Needs the native core with Embree. Default false.'),
    from: z.string().optional().describe('High to low poly: a detailed object (a sculpt, a dense mesh) placed over this one, whose shape is baked into this object\'s normal map, so the simple model shades like the detailed one. A built-in shape becomes a model first. Needs Embree.'),
    cage: z.number().positive().optional().describe('With from: how far either side of this surface the detail may lie, canvas pixels. Default 4% of the longest side; raise it if the answer says few rays found the detail.'),
    hide_from: z.boolean().optional().describe('With from: hide the detailed object afterwards. Default true.'),
    flatten: z.boolean().optional().describe('Merge the paint into the model (default true). false only saves files.'),
    folder: z.string().optional().describe('Folder to save the maps in, as PNG files.'),
    maps: z.array(z.enum(['color', 'roughness', 'metalness', 'orm', 'normal', 'height', 'occlusion', 'curvature', 'thickness'])).optional().describe('Which maps to save. Default all that exist. thickness (white thick, for subsurface and print checks) is ray traced and needs Embree.')
  },
  run: async (args) => text(await bridge.call('bake_3d', { ...args, ...(args.folder ? { folder: expandPath(String(args.folder)) } : {}) }))
})

const MESH_OP_NAMES = [
  'select', 'move', 'scale', 'rotate', 'extrude', 'inset', 'loop_cut', 'knife', 'bridge', 'bevel', 'merge', 'fill', 'delete', 'flip', 'smooth',
  'subdivide', 'triangulate', 'quads', 'shade', 'symmetrize', 'crease', 'remesh', 'retopo', 'decimate', 'multires', 'apply_multires'
] as const
const Vec3Spec = z.union([z.tuple([z.number(), z.number(), z.number()]), z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() })])
const AxisSpec = z.enum(['x', 'y', 'z'])
const MeshOpSpec = z
  .object({
    op: z.enum(MESH_OP_NAMES),
    // select
    all: z.boolean().optional(),
    none: z.boolean().optional(),
    invert: z.boolean().optional(),
    faces: z.union([z.array(z.number().int().min(0)), z.number().int().min(4)]).optional().describe('select: face ids. remesh, retopo, decimate: the face count to aim for.'),
    verts: z.array(z.number().int().min(0)).optional(),
    facing: z.enum(['up', 'down', 'left', 'right', 'front', 'back']).optional().describe('select: faces pointing this way.'),
    normal: Vec3Spec.optional(),
    within: z.number().min(0).max(180).optional().describe('select facing/normal: degrees off that still count. Default 30.'),
    region: z
      .object({ x: z.tuple([z.number(), z.number()]).optional(), y: z.tuple([z.number(), z.number()]).optional(), z: z.tuple([z.number(), z.number()]).optional() })
      .optional()
      .describe('select: vertices inside a box, each axis a [from, to] fraction of the model\'s bounds (0 = left/bottom/back, 1 = right/top/front).'),
    grow: z.number().int().min(1).max(50).optional(),
    shrink: z.number().int().min(1).max(50).optional(),
    extend: z.boolean().optional().describe('select: add to the selection instead of replacing it.'),
    loop: z
      .object({
        face: z.number().int().min(0),
        point: Vec3Spec.optional().describe('A point on the face: the loop crosses the face\'s edge nearest it.'),
        along: z.union([AxisSpec, Vec3Spec]).optional().describe('Without a point: the way the loop runs. Default x.'),
        edges: z.boolean().optional().describe('Pick the edge loop (points) along that edge instead of the ring of faces.')
      })
      .optional()
      .describe('select: a loop through a face, as Alt+click in Blender. Stops at triangles, n-gons and points without four edges.'),
    // transforms
    by: z.union([z.number(), Vec3Spec]).optional().describe('move: offset in pixels (y up, z toward the viewer). scale: factor, or per axis.'),
    along: z.literal('normal').optional(),
    distance: z.number().optional().describe('move along normal, extrude: pixels. merge: weld vertices closer than this instead.'),
    proportional: z.number().min(0).optional().describe('Proportional editing: unselected vertices within this many pixels follow, fading out.'),
    symmetry: AxisSpec.optional().describe('Mirror the change across this axis of the object.'),
    x: z.number().optional(),
    y: z.number().optional(),
    z: z.number().optional(),
    about: z.enum(['selection', 'object']).optional(),
    // topology
    individual: z.boolean().optional().describe('extrude/inset: each face on its own.'),
    thickness: z.number().optional().describe('inset: pixels in from the edge. Default a quarter of the face.'),
    depth: z.number().optional().describe('inset: push the inner face out (+) or in (-), pixels.'),
    around: z.union([AxisSpec, Vec3Spec]).optional().describe('loop_cut: the axis the loop goes round (default the longest). rotate: the direction to turn about, with degrees.'),
    degrees: z.number().optional().describe('rotate: how far to turn about around.'),
    at: z.union([z.number(), z.enum(['center', 'first'])]).optional().describe('loop_cut, knife: where along the axis, 0 to 1 (loop_cut, between the rings it crosses) or pixels (knife). merge: center or first.'),
    cuts: z.number().int().min(1).max(32).optional(),
    face: z.number().int().min(0).optional().describe('loop_cut: start at this face instead of an axis; the cut crosses its edge nearest point.'),
    point: Vec3Spec.optional().describe('loop_cut with face: a point on that face.'),
    width: z.number().min(0.01).optional().describe('bevel: how far the strip reaches onto each face, pixels. Default 8.'),
    segments: z.number().int().min(1).max(16).optional().describe('bevel: 1 is a flat chamfer, more round it.'),
    axis: AxisSpec.optional(),
    what: z.enum(['faces', 'verts']).optional(),
    iterations: z.number().int().min(1).max(100).optional(),
    factor: z.number().min(0).max(1).optional(),
    levels: z.number().int().min(0).max(5).optional().describe('subdivide: Catmull-Clark steps. multires: levels over the cage (0 removes it).'),
    smooth: z.union([z.boolean(), z.number().min(0).max(180)]).optional().describe('subdivide: false for a flat cut. shade: true (smooth), false (flat) or the angle in degrees where edges turn sharp.'),
    angle: z.number().optional().describe('crease: every edge that bends more than this many degrees, whatever is picked.'),
    weight: z.number().min(0).max(1).optional().describe('crease: 1 stays sharp (default), less rounds off tightly, 0 removes the crease.'),
    border: z.boolean().optional().describe('crease: the open edges.'),
    keep: z.enum(['+', '-']).optional(),
    voxel: z.number().min(0.25).optional().describe('remesh: voxel size in pixels.'),
    ratio: z.number().min(0.01).max(1).optional().describe('decimate: share of faces to keep.')
  })
  .describe('One edit.')

tool('edit_mesh', {
  title: 'Edit a 3D object\'s mesh',
  description:
    'Edit mode, like Blender\'s: works on the object\'s polygons (quads where it can) in its own pixels around its centre, y up, z toward the viewer. ops run in order on a selection that carries over between calls; select first. ' +
    'select (all, none, invert, faces, verts, facing, normal + within, region fractions of the bounds, loop through a face, grow, shrink, extend), move (by, or along normal by distance), scale, rotate (degrees x/y/z, or degrees about any around direction), each with proportional falloff and symmetry; ' +
    'extrude, inset (thickness, depth), loop_cut (around an axis, or from a face and point; cuts), knife (a plane across an axis), bridge (two selected face groups joined by a tube), bevel (the edges whose both ends are picked: width, segments to round them), merge, fill (holes), delete, flip, smooth, subdivide (Catmull-Clark), triangulate, quads, shade, symmetrize, crease (the edges whose both ends are picked stay sharp when the model is subdivided or smoothed, and shade as a clean line: weight, angle, border). ' +
    'Whole-model ops: remesh (voxel, even quads; closes holes, joins overlaps), retopo (a clean quad skin of about faces), decimate (ratio or faces), multires (levels of subdivision over a cage: sculpt fine detail with sculpt_3d, edit the cage and the detail follows), apply_multires. ' +
    'Primitives (cube, sphere, cylinder, cone, plane) start from clean quad cages; other shapes from their drawn surface with modifiers applied. The object becomes a model (shape mesh). One call is one undo step. Returns face and vertex counts and the selection.',
  input: {
    id: z.string().describe('The object.'),
    ops: z.array(MeshOpSpec).min(1).max(100),
    label: z.string().optional()
  }
})

tool('sculpt_3d', {
  title: 'Sculpt a 3D object',
  description:
    'Sculpts a 3D object with brushes, like Blender\'s sculpt mode or ZBrush. strokes are point lists in canvas pixels, as draw_brush_stroke takes them: each stroke starts where its first point lands on the model and follows the pointer across the surface. ' +
    'Brushes: draw (raise; invert to dig), clay (clay strips: build up flat layers), inflate (swell along normals), grab (drag a region along with the pointer), smooth, crease (a sharp cut line; invert for a ridge), flatten, pinch, snake_hook (pull out horns, ears, limbs: use detail so they stay smooth), mask (protect areas from later strokes; invert to clear). ' +
    'symmetry mirrors strokes across the object\'s x axis by default. detail turns on dynamic topology: triangles under the brush are split or joined to keep edges about that many pixels long, so detail goes where you sculpt. Without it the faces and texture stay and only shapes change. With multires (edit_mesh multires) the fine level is sculpted. One call is one undo step.',
  input: {
    id: z.string().describe('The object.'),
    brush: z.enum(['draw', 'clay', 'inflate', 'grab', 'smooth', 'crease', 'flatten', 'pinch', 'snake_hook', 'mask']),
    strokes: z.array(z.object({ points: z.array(z.array(z.number()).min(2).max(3)).min(1).describe('[[x,y], [x,y,pressure], …] in canvas pixels.') })).min(1).max(100),
    radius: z.number().min(1).max(2000).optional().describe('Brush radius in the object\'s pixels (about canvas pixels at the default view). Default 15% of the object.'),
    strength: z.number().min(0).max(1).optional().describe('Default 0.5.'),
    invert: z.boolean().optional(),
    symmetry: z.enum(['x', 'y', 'z', 'none']).optional().describe('Default x.'),
    detail: z.number().min(0.5).max(200).optional().describe('Dynamic topology: edge length to keep under the brush, pixels.'),
    front_only: z.boolean().optional().describe('Leave surfaces facing away alone (thin parts).'),
    shape_key: z.string().max(60).optional().describe('Sculpt into this shape key (made if new; sculpting it again adds to it) and leave the model\'s own shape alone. Animate its weight with animate_layer { keyframes: [{ object, shape_key, time, value }] }. No detail (dynamic topology).')
  }
})

tool('shape_keys_3d', {
  title: 'Shape keys',
  description:
    'A model\'s shape keys (morph targets: a smile, a blink, a squash), mixed into its own shape by weight. Make them by sculpting with sculpt_3d { shape_key: "Smile" }, or from a reshaped copy with the same points (from_object). ' +
    'set changes a key\'s resting weight or name; animate weights with animate_layer keyframes { object, shape_key }, drivers or clips. remove deletes keys. One undo step.',
  input: {
    id: z.string().describe('The model.'),
    set: z.array(z.object({ key: z.string().describe('Name or id.'), value: z.number().min(-1).max(2).optional(), name: z.string().max(60).optional() })).max(64).optional(),
    remove: z.array(z.string()).max(64).optional(),
    from_object: z.object({ object: z.string(), name: z.string().max(60).optional() }).optional()
  }
})

const ConstraintSpec = {
  kind: z.enum(['track_to', 'copy_location', 'copy_rotation', 'copy_scale', 'child_of', 'limit_location', 'limit_rotation']).optional()
    .describe('track_to aims a side of the object at the target (eyes, heads, cameras, spotlights). copy_location / copy_rotation / copy_scale match the target (with offset: follow its change and keep the gap). child_of rides along with the target as if parented, from where both are now. limit_location / limit_rotation keep it inside min and max.'),
  target: z.string().nullable().optional().describe('The object or group (same 3D layer) it follows. Not used by the limits.'),
  influence: z.number().min(0).max(1).optional().describe('How much of the result is used. Default 1.'),
  on: z.boolean().optional(),
  axes: z.array(z.enum(['x', 'y', 'z'])).min(1).max(3).optional().describe('Copy and limit kinds: the axes it acts on. Default all.'),
  offset: z.boolean().optional().describe('Copy kinds: follow the target\'s movement from now on, keeping the current gap, instead of jumping onto it.'),
  aim: z.enum(['+x', '-x', '+y', '-y', '+z', '-z']).optional().describe('track_to: the side that faces the target. +z (default) is the front, toward the viewer; +y the top.'),
  min: z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() }).optional().describe('Limits: canvas pixels (limit_location; y down) or degrees (limit_rotation; z clockwise).'),
  max: z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() }).optional(),
  reset: z.boolean().optional().describe('update: take the target\'s current place as the new starting point.')
}

const Point = z.union([z.tuple([z.number(), z.number()]), z.tuple([z.number(), z.number(), z.number()])])
const BoneIkSpec = z.object({
  target: z.string().optional().describe('What the bone reaches for: a control bone of this rig (by name) or an object id.'),
  chain: z.number().int().min(1).max(16).optional().describe('Bones that bend, this one included (2 for an arm or leg). Default 2.'),
  pole: z.string().nullable().optional().describe('The middle joint (elbow, knee) bends toward this bone or object.'),
  influence: z.number().min(0).max(1).optional(),
  on: z.boolean().optional()
})
const BoneSpec = z.object({
  name: z.string().max(60).optional().describe('Bone name (unique in the rig). For update, the new name when bone is given.'),
  bone: z.string().optional().describe('update only: the bone (name or id).'),
  parent: z.string().nullable().optional().describe('The bone it hangs from (name or id); null for none.'),
  head: Point.optional().describe('Rest joint where it turns, canvas pixels [x, y] or [x, y, z] (z toward the viewer). add: defaults to the parent\'s tail.'),
  tail: Point.optional().describe('Rest end of the bone.'),
  roll: z.number().optional().describe('Degrees about the bone.'),
  deform: z.boolean().optional().describe('false: a control bone (an IK target) that moves no skin.'),
  ik: BoneIkSpec.nullable().optional().describe('Inverse kinematics: the chain ending in this bone reaches its tip for the target. null removes it.')
})

tool('rig_3d', {
  title: 'Rig a 3D character (bones, skinning, IK, posing)',
  description:
    'Rigs are 3D groups with bones. Leave out id to make one (objects go inside it), or give a rig id to change it. In one call, in this order: auto (auto-rig), add/update/remove bones, reset_pose, pose, show_bones, unbind, fingers, bind, weights, attach. One undo step.\n' +
    'auto { template: "biped", objects: [the parts], markers?, ik? } puts hips, spine, chest, neck, head, shoulders, arms, hands, legs and feet where the parts are (mascot proportions), with IK feet (foot_ik.L, foot_ik.R; the knees bend toward knee_pole.L/R, in front of them; ik: "all" adds hand_ik.L/R), and binds the parts with automatic weights. Bone names end in .L (the character\'s left, the canvas right when it faces you) or .R. Markers override joints, canvas pixels: head_top, neck, chest, hips, shoulder_l, elbow_l, wrist_l, hand_l, hip_l, knee_l, ankle_l, toe_l (and _r; one side is mirrored if only it is given); fingers: true also gives the hands finger bones when their mesh has separate fingers. auto { template: "chain", from, to, count, prefix, objects } makes a tail or antenna.\n' +
    'pose turns bones from rest, in degrees in each bone\'s own axes: rotation.z turns it in the picture (clockwise), x tips it toward the viewer, y twists it; position shifts it in canvas pixels (x right, y down, z toward the viewer, as the rig sits at rest): move IK controls like foot_ik.L this way. To animate bones, key them with animate_layer { keyframes: [{ object: <bone id>, property: "rotation_z", time, value }] } (bones take x, y, z, rotation_x/y/z and scale), or move IK controls.\n' +
    'fingers adds bones for the fingers it finds in the mesh of the hands (thumb_01.L to pinky_03.R, three each) and binds that mesh again; rotation.x bends them toward the palm.\n' +
    'bind skins objects to bones with automatic weights that go by the way through the body, so a coat\'s side doesn\'t follow the arm hanging beside it (bind all parts of a character in one call; mode "near": by straight distance only; "rigid": all on the nearest bone); bones limits which bones move it. weights paints them by hand: add, subtract or set a bone\'s share in a ball around a point, or smooth. attach makes an object ride a bone without bending (a hat on the head). The answer lists the bones, their ids and where their joints show now.',
  input: {
    id: z.string().optional().describe('The rig (or one of its bones). Leave out to make a new rig.'),
    name: z.string().max(80).optional(),
    objects: z.array(z.string()).max(200).optional().describe('New rig only: objects or groups to put inside it.'),
    auto: z
      .object({
        template: z.enum(['biped', 'chain']).optional(),
        objects: z.array(z.string()).max(200).optional(),
        markers: z.record(z.string(), Point).optional(),
        ik: z.union([z.enum(['legs', 'all', 'none']), z.boolean()]).optional().describe('biped IK controls: legs (default: feet stay planted, move foot_ik.L/R), all (hands too: move hand_ik.L/R; turning the arm bones then does nothing) or none.'),
        bind: z.boolean().optional().describe('Bind the objects with automatic weights. Default true.'),
        fingers: z.boolean().optional().describe('biped: find the fingers and give them bones.'),
        from: Point.optional(),
        to: Point.optional(),
        count: z.number().int().min(1).max(64).optional(),
        prefix: z.string().max(40).optional()
      })
      .optional(),
    add: z.array(BoneSpec).max(200).optional(),
    update: z.array(BoneSpec).max(200).optional(),
    remove: z.array(z.string()).max(200).optional(),
    pose: z
      .array(
        z.object({
          bone: z.string(),
          rotation: z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() }).optional(),
          position: z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() }).optional(),
          scale: z.number().positive().optional()
        })
      )
      .max(200)
      .optional(),
    reset_pose: z.boolean().optional().describe('Every bone back to rest first.'),
    bind: z.array(z.object({ object: z.string(), bones: z.array(z.string()).max(64).optional(), mode: z.enum(['smooth', 'near', 'rigid']).optional(), smooth: z.number().int().min(0).max(200).optional().describe('Rounds of evening out over the surface. Default: enough to spread about 1% of the body\'s size; 0 for none.') })).max(200).optional(),
    fingers: z
      .union([
        z.boolean(),
        z.object({
          side: z.enum(['left', 'right', 'both']).optional(),
          objects: z.array(z.string()).max(50).optional().describe('The meshes the hands are part of. Default: what the rig moves.'),
          bind: z.boolean().optional().describe('Bind the hands again with their new bones. Default true.')
        })
      ])
      .optional(),
    weights: z
      .array(
        z.object({
          object: z.string(),
          bone: z.string().optional(),
          mode: z.enum(['add', 'subtract', 'set', 'smooth']).optional().describe('Default add.'),
          at: Point.optional().describe('Middle of the brush as the rig sits at rest, canvas pixels [x, y, z]. Leave out for the whole object.'),
          radius: z.number().positive().optional().describe('Default 40 px.'),
          strength: z.number().min(0).max(1).optional(),
          value: z.number().min(0).max(1).optional().describe('set: the share to give the bone. Default 1.'),
          times: z.number().int().min(1).max(50).optional().describe('smooth: rounds. Default 5.')
        })
      )
      .max(200)
      .optional(),
    unbind: z.array(z.string()).max(200).optional(),
    attach: z.array(z.object({ object: z.string(), bone: z.string() })).max(200).optional(),
    show_bones: z.boolean().optional().describe('Draw the bones over the view (they never render).')
  }
})

const StripSpec = z.object({
  id: z.string().optional().describe('update: the strip.'),
  action: z.string().optional().describe('The action or pose (name or id).'),
  rig: z.string().optional().describe('The rig it plays on (defaults to rig).'),
  start: z.number().optional().describe('Timeline seconds where it starts (default: the playhead).'),
  start_beat: z.number().optional().describe('Instead of start: the soundtrack beat it starts on (from 0).'),
  beats: z.number().positive().optional().describe('Instead of speed: one pass of the clip lasts this many beats of the soundtrack.'),
  repeat: z.number().min(0.01).max(1000).optional().describe('Times it plays end to end (1.5 is allowed).'),
  speed: z.number().min(0.01).max(100).optional(),
  influence: z.number().min(0).max(1).optional(),
  blend_in: z.number().min(0).optional().describe('Seconds to fade in from what was there.'),
  blend_out: z.number().min(0).optional(),
  mode: z.enum(['replace', 'add']).optional().describe('replace (default) mixes toward the clip; add layers it on top (a nod over a walk).'),
  hold: z.number().min(0.01).optional().describe('A pose strip: seconds it holds. Default 1.'),
  muted: z.boolean().optional()
})

const PhysVec = z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() })
const PhysBody = {
  kind: z.enum(['active', 'passive', 'animated']).optional().describe('active falls and collides (default); passive stays put and is hit (a table, a floor, a bowl); animated follows its own keyframes and pushes the others.'),
  shape: z.enum(['auto', 'box', 'sphere', 'cylinder', 'hull', 'mesh']).optional().describe('Collision shape. auto: a ball, box or cylinder when the object is one, else its outer hull (active) or its true surface (passive, so a bowl holds things).'),
  mass: z.number().positive().optional().describe('Kilograms. Default: density times volume at 100 px to the metre.'),
  density: z.number().positive().optional().describe('kg per litre: 1 water and plastic, 2.7 aluminium, 8.9 a coin, 0.5 wood, 0.2 paper.'),
  friction: z.number().min(0).max(4).optional(),
  bounce: z.number().min(0).max(1).optional(),
  damping: z.number().min(0).optional(),
  angular_damping: z.number().min(0).optional(),
  velocity: PhysVec.optional().describe('Starting speed, canvas pixels per second (y down).'),
  spin: PhysVec.optional().describe('Starting spin, degrees per second about x, y and z.'),
  collide: z.boolean().optional().describe('false: feels gravity and fields but passes through everything.')
}

tool('cloth', {
  title: 'Cloth and soft bodies',
  description:
    'Turns one 3D object into cloth or a soft body, simulated in the native core (Jolt Physics) and kept as a point cache: every point on every frame, so it scrubs, renders (path traced too) and exports like keyframes. One undo step; runs as a job. ' +
    'preset: flag (pinned on its left edge, waving in a gusty wind), drape (falls over the objects under it), curtain (hangs from its top edge, stirred by a breeze), balloon (a closed shape inflated by pressure that bounces) and jelly (a closed shape that wobbles and settles). ' +
    'A plane becomes a fine grid (resolution squares across, default 40); a coarse model is split until it can fold. pin holds a side as seen on the canvas (left, right, top, bottom, top-corners, corners) or listed points. colliders: true (every other shown object), false, or ids. wind is canvas px/s (a number blows right; [x, y, z] with y down). stiffness and bend are 0..1; pressure 0..10 inflates soft bodies; weight is kg per square metre. ' +
    'The run covers start to start + duration (default the timeline, which grows to fit). clear removes the motion and keeps the model. Needs the native core with Jolt.' +
    JOB_NOTE,
  input: {
    object: z.string().describe('The 3D object to simulate.'),
    preset: z.enum(['flag', 'drape', 'curtain', 'balloon', 'jelly']).optional(),
    kind: z.enum(['cloth', 'soft']).optional().describe('cloth: a sheet; soft: a closed shape that keeps its volume.'),
    pin: z.union([z.enum(['none', 'left', 'right', 'top', 'bottom', 'top-corners', 'corners']), z.array(z.number().int().min(0)).max(10000)]).optional(),
    colliders: z.union([z.boolean(), z.array(z.string()).max(200)]).optional(),
    wind: z.union([z.number(), PhysVec]).optional().describe('Canvas pixels per second; a number blows to the right.'),
    gust: z.number().min(0).max(1).optional().describe('How much the wind comes and goes.'),
    stiffness: z.number().min(0).max(1).optional().describe('1 doesn\'t stretch.'),
    bend: z.number().min(0).max(1).optional().describe('0 folds like silk, 1 like card.'),
    pressure: z.number().min(0).max(10).optional().describe('Inflation of soft bodies (balloon about 3).'),
    damping: z.number().min(0).max(5).optional(),
    friction: z.number().min(0).max(2).optional(),
    weight: z.number().min(0.01).max(50).optional().describe('kg per square metre (cotton about 0.2).'),
    resolution: z.number().int().min(2).max(40000).optional().describe('Squares across a plane, or the most points a model is split to.'),
    gravity: z.union([z.number(), PhysVec]).optional().describe('Canvas px/s² downward (981 is Earth).'),
    start: z.number().min(0).optional(),
    duration: z.number().min(0.1).optional(),
    substeps: z.number().int().min(1).max(32).optional(),
    iterations: z.number().int().min(1).max(64).optional(),
    seed: z.number().int().optional(),
    clear: z.boolean().optional(),
    layer: z.string().optional()
  }
})

tool('smoke', {
  title: 'Smoke and fire',
  description:
    'Makes smoke or fire come off one 3D object, simulated on the GPU on a grid in a box above it (smoke rises with heat, swirls, thins out, flows around the other objects and leaves at the open sides and top). It runs from the same start as the timeline plays, so every frame scrubs, renders (path traced too) and exports the same; the answer says how far the plume got by the end. One undo step. ' +
    'preset: smoke (a grey plume), steam (white, quick to vanish), fire (flames with a little smoke; lights the scene with a flickering lamp), candle (a small steady flame), campfire (flames and a column of smoke) and explosion (a short burst of fire and smoke). ' +
    'Calling it again changes the settings on the object. The emitter can be hidden (update_3d_object visible: false) for smoke from nowhere. resolution is cells along the box\'s longest side (default 80, up to 192: finer is slower). size sets the box in canvas pixels (default from the emitter and preset). density, heat and fuel (flame) are what it gives off (0..4); buoyancy and weight are px/s² up for heat and down for smoke; vorticity (0..2) keeps swirls; turbulence (px/s²) and scale (px) stir it; wind and push are canvas px/s (a number blows right; [x, y, z] with y down); fade, cool and burn are how fast smoke thins, heat cools and flames burn up (per second); soot is the smoke flames leave; expansion bursts outward; flicker 0..1; color and thickness (0..8) the smoke\'s look; glow (0 off) and tint the flames\'. colliders: other shown objects block it (default true); floor: the box has a floor (default true, not for explosion). start is when it starts; emit how many seconds the object gives off (0 to the end). clear removes it.',
  input: {
    object: z.string().describe('The 3D object the smoke or fire comes off.'),
    preset: z.enum(['smoke', 'steam', 'fire', 'candle', 'campfire', 'explosion']).optional(),
    resolution: z.number().int().min(24).max(192).optional(),
    size: z.object({ width: z.number().min(20).max(4000).optional(), height: z.number().min(20).max(4000).optional(), depth: z.number().min(20).max(4000).optional() }).optional(),
    density: z.number().min(0).max(4).optional(),
    heat: z.number().min(0).max(4).optional(),
    fuel: z.number().min(0).max(4).optional(),
    buoyancy: z.number().optional(),
    weight: z.number().optional(),
    vorticity: z.number().min(0).max(2).optional(),
    turbulence: z.number().min(0).optional(),
    scale: z.number().min(2).optional(),
    wind: z.union([z.number(), PhysVec]).optional(),
    push: z.union([z.number(), PhysVec]).optional(),
    fade: z.number().min(0).optional(),
    cool: z.number().min(0).optional(),
    burn: z.number().min(0).optional(),
    soot: z.number().min(0).max(4).optional(),
    expansion: z.number().min(0).optional(),
    flicker: z.number().min(0).max(1).optional(),
    color: z.string().optional().describe('Smoke colour, #rrggbb.'),
    thickness: z.number().min(0).max(8).optional(),
    glow: z.number().min(0).max(8).optional(),
    tint: z.string().optional().describe('Flame tint, #rrggbb.'),
    colliders: z.boolean().optional(),
    floor: z.boolean().optional(),
    start: z.number().min(0).optional(),
    emit: z.number().min(0).optional(),
    source: z.enum(['volume', 'top']).optional().describe('volume: all of the object gives off; top: only its top (a wick, a chimney). candle uses top.'),
    substeps: z.number().int().min(1).max(8).optional(),
    iterations: z.number().int().min(4).max(200).optional(),
    seed: z.number().int().optional(),
    clear: z.boolean().optional(),
    layer: z.string().optional()
  }
})

tool('simulate', {
  title: 'Physics: rigid bodies, emitters, force fields',
  description:
    'Simulates physics on the active 3D layer and bakes it into keyframes, so the motion scrubs, renders (path traced too) and exports like any other animation. One undo step; runs as a job. ' +
    'preset builds a scene in one call: coins-pour (gold coins pour onto a wooden table; object to pour your own coin or group, table to use your own, count, duration), drop-and-bounce (objects, or the selection, drop onto a floor and bounce), confetti-burst (count paper pieces burst up from at and flutter down; colors), and the particle styles snow, rain, sparks, embers, confetti, bubbles and petals (real 3D objects with the 2D generator\'s colours, drifting in drag and turbulence; add_particles is the short way to them). ' +
    'Or set things up yourself: bodies gives objects and groups their part (a group moves as one body, every part colliding); emit throws in count copies of object (it becomes a hidden template) between start and end seconds from at (canvas pixels), spread around direction, each its own body; fields add wind, drag, turbulence, vortex or attract. gravity is canvas px/s² downward (981 is Earth at 100 px to the metre). ' +
    'The bake covers start to start + duration (default the timeline). Settings are saved with the scene: calling simulate again re-runs everything, making the copies afresh. clear removes the baked motion and the copies; bake: false only stores settings.' +
    JOB_NOTE,
  input: {
    preset: z.enum(['coins-pour', 'drop-and-bounce', 'confetti-burst', 'snow', 'rain', 'sparks', 'embers', 'confetti', 'bubbles', 'petals']).optional(),
    object: z.string().optional().describe('Preset: the coin to pour, or the confetti piece.'),
    objects: z.array(z.string()).max(200).optional().describe('drop-and-bounce: what drops.'),
    count: z.number().int().min(1).max(600).optional(),
    table: z.union([z.string(), z.boolean()]).optional().describe('coins-pour: the table to land on, or false for none.'),
    floor: z.union([z.string(), z.boolean()]).optional(),
    colors: z.array(z.string()).max(32).optional(),
    at: PhysVec.optional().describe('Preset: where things come from, canvas pixels.'),
    seed: z.number().int().optional(),
    bodies: z.array(z.object({ id: z.string(), remove: z.boolean().optional(), ...PhysBody })).max(600).optional(),
    emit: z
      .object({
        object: z.string(),
        count: z.number().int().min(1).max(600).optional(),
        start: z.number().min(0).optional(),
        end: z.number().min(0).optional(),
        at: PhysVec.optional().describe('Canvas pixels; default the template\'s position.'),
        area: PhysVec.optional().describe('Half sizes of the box they leave from, pixels.'),
        speed: z.number().min(0).optional().describe('Pixels per second.'),
        direction: PhysVec.optional().describe('Canvas axes, y down. Default straight down.'),
        spread: z.number().min(0).max(180).optional().describe('Degrees around direction.'),
        jitter: z.number().min(0).max(1).optional().describe('± share of the speed.'),
        spin_speed: z.number().min(0).optional().describe('Degrees per second at most, about random axes.'),
        tumble: z.boolean().optional().describe('Start each copy turned at random (default true).'),
        size: z.array(z.number().positive()).length(2).optional().describe('[smallest, largest] size multipliers.'),
        seed: z.number().int().optional(),
        colors: z.array(z.string()).max(32).optional().describe('Colours handed to the copies in turn.'),
        ...PhysBody
      })
      .optional(),
    fields: z
      .array(
        z.object({
          kind: z.enum(['wind', 'drag', 'turbulence', 'vortex', 'attract']),
          strength: z.number().optional().describe('wind: air speed px/s; drag: per second; turbulence: gust speed px/s; vortex: swirl speed px/s; attract: px/s² (negative pushes).'),
          direction: PhysVec.optional(),
          position: PhysVec.optional().describe('vortex and attract: the centre, canvas pixels.'),
          radius: z.number().positive().optional(),
          coupling: z.number().min(0).optional().describe('wind and turbulence: how quickly things catch the air, per second (default 2).'),
          scale: z.number().positive().optional().describe('turbulence: gust size, pixels.'),
          seed: z.number().int().optional()
        })
      )
      .max(16)
      .nullable()
      .optional(),
    gravity: z.union([z.number(), PhysVec]).optional(),
    substeps: z.number().int().min(1).max(16).optional().describe('Physics steps per frame (default 4; more for small fast things).'),
    prewarm: z.number().min(0).max(30).optional().describe('Seconds the simulation runs before the bake, so particles are already flowing on the first frame. Emitter start and end count from the start of the prewarm.'),
    start: z.number().min(0).optional(),
    duration: z.number().positive().max(120).optional(),
    bake: z.boolean().optional(),
    clear: z.boolean().optional(),
    layer: z.string().optional(),
    ...JobInput
  }
})

tool('export_web_component', {
  title: 'Export web component',
  description:
    'Writes the document as a web component into folder: a looping video (WebM and MP4, with the soundtrack) and a poster, as a React component (<Name>.tsx + CSS, for Next.js: copy the files to public/<name>) and as a plain custom element (<name>.js with <sx-name> tags), plus index.html to preview it. slots lists layers to leave out of the video and place on top as HTML at the same spot (box in % of the picture): each shows its own picture until the site gives it content (React slots prop, or a child with slot="<name>"), so titles, prices and buttons stay real text. The picture keeps its shape at any width; people who ask for less motion see the poster. A still document gives a still component. Runs as a job.' +
    JOB_NOTE,
  input: {
    folder: z.string().describe('Absolute folder path; made if missing.'),
    name: z.string().max(60).optional().describe('Component name, e.g. "Gold promo" → GoldPromo and <gold-promo>. Default the document\'s name.'),
    slots: z.array(z.union([z.string(), z.object({ layer: z.string(), name: z.string().max(40).optional() })])).max(20).optional().describe('Layers (id or name) to place as HTML slots, with the slot name (default the layer\'s).'),
    formats: z.array(z.enum(['webm', 'mp4'])).max(2).optional().describe('Default both, as this system can record them.'),
    poster_time: z.number().min(0).optional().describe('Seconds into the timeline for the poster and the slots\' pictures. Default 0.'),
    scale: z.number().min(0.1).max(1).optional().describe('Video and poster size relative to the canvas. Default 1.'),
    ...JobInput
  }
})

const Part = (styles: string, extra: string) =>
  z
    .object({
      style: z.string().describe(styles),
      length: z.number().optional().describe('Times the style\'s own length, 0.1 to 4.'),
      color: z.string().optional().describe('Default: the colour the character\'s hair has now.'),
      curl: z.number().optional().describe('0 straight to 1 tight curls.'),
      thickness: z.number().optional().describe('Of each strand, 1 is usual.'),
      strands: z.number().int().optional().describe('How many. Fewer come out wider, so the head stays covered.'),
      part: z.enum(['left', 'right', 'middle']).optional().describe('The side of the parting.'),
      seed: z.number().optional()
    })
    .nullable()
    .optional()
    .describe(extra)

tool('character_3d', {
  title: 'Change a character',
  description:
    'Changes a rigged character\'s build, face, hair and clothes. build and face are sliders from -1 to 1 (0 is as the character came); each call sets the ones it names and keeps the rest, and body, clothes, hair and bones all move together, so clips and weights carry on working and any slider goes back exactly. hair, beard and brows grow real strands on the head in a style. clothes makes garments measured on the character, with folds and open cuffs, skinned to its bones; what it wore there is hidden (not deleted), and bare arms or legs are made where short clothes show them. The rig needs the usual bone names (rig_3d auto gives them); the face needs a bone named head and eyeballs named Eye L and Eye R, or eyes. No arguments but id: lists the values and parts. One undo step.\nbuild: height, weight, muscle, shoulders, chest, belly, hips, arms, legs, neck, arm_length, leg_length, torso_length, neck_length, head_size, hand_size, foot_size.\nface: face_width, head_height, forehead, brow_ridge, brow_height, eye_size, eye_spacing, eye_height, eye_tilt, nose_length, nose_width, nose_size, nose_bridge, nose_tip, cheekbones, cheeks, mouth_width, mouth_height, lips, jaw_width, chin_length, chin_forward, ear_size, ears_out.',
  input: {
    id: z.string().optional().describe('The rig (get_canvas_info rigs_3d). Not needed when there is one.'),
    build: z.record(z.string(), z.number().nullable()).optional().describe('Body sliders, -1 to 1; null puts one back.'),
    face: z.record(z.string(), z.number().nullable()).optional().describe('Face sliders, -1 to 1; null puts one back.'),
    reset: z.boolean().optional().describe('Put every slider back to 0 first.'),
    hair: Part('buzz, crew, side_part, swept_back, messy, curly, afro, bob, long, ponytail or mohawk.', 'New hair in place of the old; null takes it off.'),
    beard: Part('stubble, short, full, goatee or mustache.', 'null takes it off.'),
    brows: Part('thin, natural or thick.', 'null takes them off.'),
    clothes: z
      .array(
        z.object({
          kind: z.string().describe('tank, tshirt, longsleeve, sweater, hoodie, trousers, joggers, shorts, skirt or dress.'),
          name: z.string().optional(),
          color: z.string().optional(),
          finish: z.string().optional().describe('A finish instead of cloth; set_material can change it later.'),
          fit: z.number().optional().describe('Room between body and cloth: 0.3 tight, 1 usual, 3 baggy.'),
          length: z.number().optional().describe('Sleeves, legs or hem, 0.3 to 1.6 times the usual.'),
          folds: z.number().optional().describe('0 smooth to 2 very creased. Default 1.'),
          replace: z.boolean().optional().describe('false keeps what is worn there showing (a layer on top).'),
          seed: z.number().optional()
        })
      )
      .optional(),
    skin_tint: z.string().optional().describe('A colour laid over the skin\'s own; #ffffff leaves it as painted.'),
    eyes: z.array(z.tuple([z.number(), z.number()])).optional().describe('The middles of both eyes, canvas pixels, seen from the front, when the head has no eyeball objects.'),
    head: z.string().optional().describe('The object hair grows on, when it isn\'t found by itself.'),
    ...JobInput
  },
  run: async (args) => text(await bridge.call('character_3d', args))
})

tool('game_version_3d', {
  title: 'Make a game version',
  description:
    'Makes heavy models light enough for a game while they look the same: cuts all the objects (or just objects: ids of objects, groups or rigs) to one triangle budget, shared so every part is equally true to the original (heads get twice the care), gives each part a clean UV layout, and bakes what was lost into pictures: a normal map from the shape, per-point and painted colours, roughness and metal. Skin weights, shape keys, animation and materials carry on working. Each light part takes its original\'s id and place; the original stays, hidden, as "name (detailed)". Then export_3d with lods writes even lighter files for far away. Budgets: a player character 50,000 to 100,000 triangles, a side character 15,000 to 30,000, a prop 500 to 10,000. One undo step. Runs as a job.',
  input: {
    objects: z.array(z.string()).optional().describe('Objects, groups or rigs. Default: everything shown on the layer.'),
    triangles: z.number().int().min(100).optional().describe('Triangles for all of them together. Default 60000.'),
    texture: z.number().int().min(64).max(4096).optional().describe('Largest picture, pixels a side; small parts get smaller ones. Default 2048.'),
    detail: z.record(z.string(), z.number()).optional().describe('Care per object id: 2 keeps it twice as true and gives it a larger picture, 0.5 half. Default 1, and 2 for what hangs on a head bone.'),
    bake: z.boolean().optional().describe('Bake the lost detail (default true; needs the native core\'s Embree). false only cuts triangles and keeps the UVs and colours.'),
    keep_detailed: z.boolean().optional().describe('Keep the originals, hidden. Default true.'),
    layer_id: z.string().optional().describe('The 3D layer; default the active one.'),
    ...JobInput
  },
  run: async (args) => text(await bridge.call('game_version_3d', args))
})

tool('check_print', {
  title: 'Check for 3D printing',
  description:
    'Measures a 3D layer\'s objects at print size (the longest side size_mm, default 100, standing on the bed as export_3d { format: "stl" } writes them) and says what would fail on a printer: open edges (not a closed solid), bad joins, an inside-out surface, walls thinner than min_wall (default 0.8 mm) and overhangs steeper than max_overhang (default 45°) that need supports. Answers per object with its size in mm, volume, grams of PLA and issues, and printable for the whole. fix: true gives open shells (cards, planes, doodle faces) a solidify wall of twice min_wall, as one undo step, and checks again.',
  input: {
    layer_id: z.string().optional().describe('The 3D layer. Default the active one.'),
    objects: z.array(z.string()).optional().describe('Only these objects or groups.'),
    size_mm: z.number().min(1).max(2000).optional(),
    min_wall: z.number().positive().max(20).optional(),
    max_overhang: z.number().min(0).max(89).optional(),
    fix: z.boolean().optional()
  },
  readOnly: false
})

tool('batch', {
  title: 'Batch (one undo step)',
  description:
    'Runs many tool calls in order as one transaction: one round trip and one undo step. Each step is { method, params }, where method is a tool name (add_3d_object, update_layer, draw_shapes, animate_layer and so on; not the job tools such as render_3d, simulate or the exports, which run on their own). A string param that is exactly "$<n>" or "$<n>.<field>" (e.g. "$0.id", "$2.objects.0.id") stands for that part of step n\'s answer, so later steps can use what earlier ones made. If a step fails, the steps before it are undone (atomic, the default) or kept (atomic: false), and the error names the step. Answers with every step\'s answer in order.',
  input: {
    steps: z.array(z.object({ method: z.string(), params: z.record(z.string(), z.unknown()).optional() })).min(1).max(200),
    atomic: z.boolean().optional().describe('Default true: a failed step undoes the ones before it.'),
    label: z.string().max(60).optional().describe('The undo step\'s name.')
  }
})

tool('add_particles', {
  title: '3D particles',
  description:
    'Adds 3D particles that move through the scene as real objects: the 3D twins of add_generator_layer\'s particles, with the same colours. style: snow, rain (from the top), sparks (a fountain from at), embers and bubbles (rising from the bottom), confetti and petals (tumbling down). Each particle is a copy of a small template (or of your own object); they drift in drag and turbulence and are baked into keyframes like simulate. count, colors, at, duration (default the timeline), seed. One undo step; runs as a job. Calling simulate later re-runs them.' +
    JOB_NOTE,
  input: {
    style: z.enum(['snow', 'rain', 'sparks', 'embers', 'confetti', 'bubbles', 'petals']),
    object: z.string().optional().describe('Your own particle object or group instead of the built-in one.'),
    count: z.number().int().min(1).max(600).optional(),
    colors: z.array(z.string()).max(32).optional(),
    at: PhysVec.optional().describe('Where they come from, canvas pixels (sparks: the fountain).'),
    duration: z.number().positive().max(120).optional(),
    seed: z.number().int().optional(),
    layer: z.string().optional(),
    ...JobInput
  },
  // A short way to simulate's particle presets: the app answers it as simulate.
  local: true,
  run: async (args) => {
    const { style, ...rest } = args
    return text(await bridge.call('simulate', { preset: style, ...rest }))
  }
})

tool('soundtrack', {
  title: 'Soundtrack and beats',
  description:
    'A sound for the animation: it plays with the timeline, goes into MP4 and WebM exports, and its beats are found so motion can be cut to the music. Keyframes, presets (animate_layer, animate_camera) and clip strips (clips_3d start_beat, beats) can then be placed by beat instead of seconds, and drivers can read beat, bar and beat_phase. ' +
    'path adds or replaces the sound (MP3, WAV, OGG, M4A, FLAC) and finds its beats. offset moves it on the timeline (its beats move with it). detect finds the beats again (bpm when the tempo is known; even keeps them on an exact grid). beats sets them by hand: a list of seconds, or { bpm, first }. fit_timeline makes the timeline as long as the sound; fit_bars as long as that many bars. With nothing to do, says what is there. One undo step.',
  input: {
    path: z.string().optional(),
    remove: z.boolean().optional(),
    offset: z.number().optional().describe('Timeline seconds where the sound starts; negative skips its start.'),
    gain: z.number().min(0).max(2).optional(),
    beats_per_bar: z.number().int().min(1).max(16).optional(),
    detect: z.object({ bpm: z.number().min(20).max(400).optional(), min_bpm: z.number().min(30).max(300).optional(), max_bpm: z.number().min(30).max(300).optional(), even: z.boolean().optional() }).optional(),
    beats: z.union([z.array(z.number()).max(20000), z.object({ bpm: z.number().min(20).max(400), first: z.number().optional() })]).optional(),
    fit_timeline: z.boolean().optional(),
    fit_bars: z.number().positive().optional()
  }
})

const SEQUENCE_OPS = ['add_clip', 'add_track', 'remove_track', 'move', 'trim', 'split', 'remove', 'set_transition', 'set_audio', 'set_speed', 'set_track', 'clear'] as const

tool('edit_sequence', {
  title: 'Edit the video sequence',
  description:
    'Cuts video on the timeline: video tracks (the first is drawn on top) hold videos (MP4, WebM, MOV), pictures and clips of this canvas\'s own animation; audio tracks hold sounds. Clips on a track never overlap. When the sequence has clips, export_animation renders it (pictures and the mixed sound of every clip and the soundtrack) instead of the canvas. ops run in order and the whole call is one undo step; if one fails nothing changes. Later ops can name what an earlier op made as "$<index>" (its clip, the right half of a split, or a new track). Times are timeline seconds. ' +
    'add_clip { path | source: "document", track?, start? (default: the end of the track), in? (source seconds), length?, speed?, volume?, fade_in?, fade_out?, mode? } (a video file on an audio track adds only its sound). ' +
    'move { clip, start?, track?, mode? }. mode "error" (default) refuses to cover another clip, "insert" pushes later clips along, "overwrite" cuts away what is under it. trim { clip, start? (new left edge; the in point moves with it), end? (new right edge) }. split { time? (default the playhead), clip? (default every clip under time) }. remove { clip, ripple? (close the gap) }. ' +
    'set_transition { clip, kind: crossfade | dip-black | dip-white | wipe | none, duration? (default 0.5, centred on the cut), direction? (wipes: left, right, up, down) } joins clip to the clip right after it (they must touch). set_audio { clip, volume?, fade_in?, fade_out?, muted? } or { track, volume?, muted? }. set_speed { clip, speed } (0.1 to 10; its length changes). set_track { track, hidden?, muted?, volume?, name? }. add_track { kind: video | audio }, remove_track { track }, clear. ' +
    'show opens the timeline on the Sequence view. Answers with the sequence as get_sequence does.',
  input: {
    ops: z
      .array(
        z.object({
          op: z.enum(SEQUENCE_OPS),
          path: z.string().optional().describe('add_clip: a video, picture or sound file.'),
          source: z.literal('document').optional().describe('add_clip: a clip of this canvas\'s animation instead of a file.'),
          clip: z.string().optional().describe('A clip id from get_sequence, or "$<n>" for the clip operation n made.'),
          track: z.string().optional().describe('A track id (V1, V2, A1, ...), or "$<n>" for a track operation n added.'),
          start: z.number().min(0).optional(),
          end: z.number().min(0).optional(),
          in: z.number().min(0).optional().describe('Source seconds the clip starts from.'),
          length: z.number().positive().optional(),
          time: z.number().min(0).optional(),
          speed: z.number().min(0.1).max(10).optional(),
          volume: z.number().min(0).max(2).optional(),
          fade_in: z.number().min(0).optional(),
          fade_out: z.number().min(0).optional(),
          muted: z.boolean().optional(),
          hidden: z.boolean().optional(),
          ripple: z.boolean().optional(),
          mode: z.enum(['error', 'insert', 'overwrite']).optional(),
          kind: z.string().optional().describe('set_transition: crossfade, dip-black, dip-white, wipe or none. add_track: video or audio.'),
          duration: z.number().positive().optional(),
          direction: z.enum(['left', 'right', 'up', 'down']).optional(),
          name: z.string().max(80).optional()
        })
      )
      .min(1)
      .max(200),
    show: z.boolean().optional().describe('Open the timeline on the Sequence view, so the canvas shows the cut.'),
    label: z.string().optional().describe('Name of this step in the user\'s history.')
  },
  run: async (args) => {
    const ops = (args.ops as Record<string, unknown>[]).map((o) => (typeof o.path === 'string' ? { ...o, path: expandPath(o.path) } : o))
    return text(await bridge.call('edit_sequence', { ...args, ops }))
  }
})

tool('get_sequence', {
  title: 'Read the video sequence',
  description:
    'The sequence: its tracks with their clips (start, end, in and out points, speed, volume, fades), transitions (with the window they cover) and media. With time, also what is seen (each track\'s clips and their source times, opacity and wipe area) and heard (each sound\'s source time and gain) at that moment; with image, a picture of the cut at time (or the playhead).',
  input: {
    time: z.number().min(0).optional(),
    image: z.boolean().optional(),
    max_size: z.number().int().min(64).max(2048).optional()
  },
  readOnly: true,
  run: async (args) => {
    const r = await bridge.call<Record<string, unknown> & { image?: { data: string; mimeType: string } }>('get_sequence', args)
    const { image, ...rest } = r
    if (!image) return text(rest)
    return { content: [{ type: 'image', data: image.data, mimeType: image.mimeType }, { type: 'text', text: JSON.stringify(rest) }] }
  }
})

tool('clips_3d', {
  title: 'Animation clips, the pose library and strips',
  description:
    'Reusable animation for rigs (see rig_3d). Actions are clips of bone motion and poses are single moments (the pose library); both name bones by name, so they work on any rig with those bone names (every auto-rigged biped). Strips play an action on a rig from a time, repeating, at a speed, faded in and out, mixed by influence: later strips go on top, and the layer\'s own keyframes on top of all strips. One undo step. Order in one call: capture, define, import_bvh, save_pose, rename, apply_pose, paste, strips, delete. With nothing to do, lists actions, poses and strips.\n' +
    'capture { name, from, to, remove_keys } turns the rig\'s bone keyframes into an action (times from 0). define { name, keys: [{ bone, property, time, value, ease }] } writes one directly, or define { name, mirror_of } makes the left-right mirror of another. save_pose { name } stores the rig\'s pose at the playhead. apply_pose { pose, time?, influence?, mirror? } keys every bone of a pose at time (or sets the resting pose without time). paste { action, time } copies an action\'s keyframes onto the timeline. import_bvh { path } retargets motion capture onto the rig by bone direction (T-pose captures fit A-pose characters).',
  input: {
    rig: z.string().optional().describe('The rig (rig_3d id) for capture, save_pose, apply_pose, paste and new strips.'),
    capture: z.object({ name: z.string().max(80).optional(), from: z.number().min(0).optional(), to: z.number().min(0).optional(), remove_keys: z.boolean().optional() }).optional(),
    define: z
      .object({
        name: z.string().max(80).optional(),
        length: z.number().min(0).optional(),
        keys: z.array(z.object({ bone: z.string(), property: z.string().describe('rotation_x/y/z (degrees), x/y/z (pixels), scale'), time: z.number().min(0), value: z.number(), ease: z.string().optional() })).max(20000).optional(),
        mirror_of: z.string().optional()
      })
      .optional(),
    save_pose: z.object({ name: z.string().max(80).optional(), bones: z.array(z.string()).max(200).optional() }).optional(),
    apply_pose: z.object({ pose: z.string(), time: z.number().min(0).optional(), beat: z.number().optional().describe('Instead of time: a soundtrack beat (from 0).'), influence: z.number().min(0).max(1).optional(), mirror: z.boolean().optional(), bones: z.array(z.string()).max(200).optional(), ease: z.string().optional() }).optional(),
    paste: z.object({ action: z.string(), time: z.number().min(0).optional(), beat: z.number().optional(), mirror: z.boolean().optional() }).optional(),
    strips: z.object({ add: z.array(StripSpec).max(200).optional(), update: z.array(StripSpec).max(200).optional(), remove: z.array(z.string()).max(200).optional() }).optional(),
    import_bvh: z
      .object({
        path: z.string().optional().describe('A .bvh motion capture file.'),
        text: z.string().max(64 * 1024 * 1024).optional().describe('Or the BVH text itself.'),
        name: z.string().max(80).optional(),
        fps: z.number().min(1).max(120).optional().describe('Keys per second (default 30, at most the capture\'s rate).'),
        root_motion: z.boolean().optional().describe('Move the hips with the capture; off keeps the character in place.'),
        scale: z.number().positive().optional().describe('Pixels per capture unit for root motion (worked out from the leg length by default).'),
        map: z.record(z.string(), z.string()).optional().describe('{ bone: joint } for names it can\'t match (Mixamo, CMU and most others match by themselves).'),
        from: z.number().min(0).optional(),
        to: z.number().min(0).optional(),
        tolerance: z.number().min(0).max(10).optional().describe('Degrees a straight line may be off before a key is kept (default 0.3).'),
        start: z.number().optional().describe('Also play it from this time on a strip.'),
        repeat: z.number().min(0.01).max(1000).optional(),
        keep_ik: z.boolean().optional().describe('Leave IK on; by default IK is turned off on the chains the capture moves.')
      })
      .optional(),
    rename: z.array(z.object({ action: z.string(), name: z.string().max(80) })).max(200).optional(),
    delete: z.array(z.string()).max(500).optional().describe('Actions or poses to delete (their strips go too).')
  }
})

tool('constrain_3d', {
  title: 'Constrain 3D object',
  description:
    'Constraints, as in Blender: make a 3D object or group aim at another (track_to), copy its position, turn or scale, ride along with it (child_of), or stay inside limits. They apply after keyframes and drivers, in order, every frame, so a head that tracks a moving ball keeps tracking it in animation. ' +
    'add new ones, update by constraint id, remove ids, or clear all. One undo step. Returns the object\'s constraints.',
  input: {
    id: z.string().describe('The object or group to constrain.'),
    add: z.array(z.object(ConstraintSpec)).max(16).optional(),
    update: z.array(z.object({ id: z.string(), ...ConstraintSpec })).max(16).optional(),
    remove: z.array(z.string()).max(32).optional(),
    clear: z.boolean().optional()
  }
})

tool('save_asset', {
  title: 'Save 3D asset',
  description:
    'Saves objects and groups (or the whole 3D layer, or its light rig with kind "lights") to the asset library with a name, tags and a thumbnail, so place_asset can put it into any picture by name. slots names a part that placing can swap out, e.g. { logo: "<object id>" }: place_asset { logo } puts a logo where that placeholder is. Saving under an existing name replaces it.',
  input: {
    name: z.string().min(1).max(60),
    ids: z.array(z.string()).optional().describe('Objects or groups to save (whole groups). Default the whole 3D layer.'),
    layer_id: z.string().optional(),
    tags: z.array(z.string()).max(12).optional(),
    slots: z.record(z.string(), z.string()).optional().describe('Slot name to the placeholder object\'s id.'),
    kind: z.enum(['lights']).optional().describe('Save the lights and lighting instead of objects.')
  }
})

tool('place_asset', {
  title: 'Place 3D asset',
  description:
    'Puts an asset from the library on the active 3D layer (or a new one) as one group: your saved assets, or the built-in kit (Coin, Podium card, Gift box, Link card, Banner holder, Social tile). material restyles its body with a library material (gold, silver, bronze...); logo fills its logo slot with a logo (.svg, .png or .jpg path, or SVG markup), extruded; text fills it with 3D text instead. Without either the slot stays an empty holder. "Place the gold coin with this logo" is one call. One undo step.',
  input: {
    asset: z.string().describe('Its name or id (list_assets).'),
    x: z.number().optional(),
    y: z.number().optional(),
    z: z.number().optional(),
    size: z.number().positive().optional().describe('Longest side in pixels. Default its saved size.'),
    rotation: z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional() }).optional().describe('Degrees. Default the asset\'s own tilt.'),
    material: z.string().optional().describe('A library material for its body.'),
    color: z.string().optional().describe('A colour for its body.'),
    logo: z.string().optional(),
    text: z.string().max(40).optional(),
    font: z.string().optional().describe('Google font for text.'),
    logo_color: z.string().optional(),
    name: z.string().max(80).optional()
  },
  run: async (args) => text(await bridge.call('place_asset', { ...args, ...(typeof args.logo === 'string' && !args.logo.trim().startsWith('<') ? { logo: expandPath(args.logo) } : {}) }))
})

tool('list_assets', {
  title: 'List 3D assets',
  description: 'Lists the asset library: the built-in kit and assets saved with save_asset, with names, tags, kinds and slots. query matches names and tags. preview shows one asset\'s thumbnail. delete removes one of your own.',
  input: {
    query: z.string().optional(),
    tag: z.string().optional(),
    preview: z.string().optional().describe('The name or id of an asset to look at: answers with its thumbnail.'),
    delete: z.string().optional().describe('The name or id of a saved asset to delete.')
  },
  run: async (args) => {
    const r = await bridge.call<{ data?: string; mimeType?: string; name?: string }>('list_assets', args)
    if (args.preview !== undefined && r.data) return { content: [{ type: 'image', data: r.data, mimeType: r.mimeType ?? 'image/png' }, { type: 'text', text: `${r.name}, as the asset library shows it.` }] }
    return text(r)
  }
})

tool('blender_render', {
  title: 'Render in Blender',
  description:
    'Renders a 3D layer in Blender (Cycles by default) with the same view, lights and canvas shadow, and puts the picture on a new layer. Needs Blender installed; the answer says when it is not. A 1024 px Cycles render at 128 samples takes seconds on a GPU.' + JOB_NOTE,
  input: {
    layer_id: z.string().optional(),
    engine: z.enum(['cycles', 'eevee']).optional(),
    samples: z.number().int().min(1).max(4096).optional().describe('Default 128.'),
    denoise: z.boolean().optional(),
    transparent: z.boolean().optional().describe('See-through background with the shadow on the canvas (default true).'),
    light_scale: z.number().positive().optional().describe('Brighten or dim every light (default 1).'),
    name: z.string().max(80).optional().describe('The new layer\'s name.'),
    ...JobInput
  }
})

tool('blender_process', {
  title: 'Change 3D objects in Blender',
  description:
    'Sends objects to Blender, runs its tools on them in order, and brings the result back in their place (one undo step): decimate { ratio } (fewer triangles), remesh { detail } (even voxel mesh; detail as a fraction of the size), subdivide { levels }, smooth { iterations }, triangulate, weld { distance }, shade_smooth, shade_flat. They come back as imported meshes with their materials. Needs Blender installed.' + JOB_NOTE,
  input: {
    ids: z.array(z.string()).min(1).describe('Objects or groups.'),
    steps: z
      .array(
        z.object({
          op: z.enum(['decimate', 'remesh', 'subdivide', 'smooth', 'triangulate', 'weld', 'shade_smooth', 'shade_flat']),
          ratio: z.number().min(0.01).max(1).optional(),
          detail: z.number().min(0.002).max(0.5).optional(),
          levels: z.number().int().min(1).max(4).optional(),
          iterations: z.number().int().min(1).max(50).optional(),
          distance: z.number().positive().optional()
        })
      )
      .min(1)
      .max(12),
    ...JobInput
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
  shape_key: z.string().optional().describe('With "object": key the weight of this shape key (its name or id) instead of a property: 0 none, 1 the full shape.'),
  input: z.string().optional().describe('With "object": key this input of the object\'s geometry nodes (its name from explain_geometry), e.g. "Count"; one number of a vector or colour as "Size.x" or "Colour.red" (0 to 1). Copies, shapes and sizes then grow and change over time.'),
  step: z.string().optional().describe('With "input": which geometry nodes step, when the object has several.'),
  property: z
    .string()
    .optional()
    .describe(
      `Layer properties: ${ANIM_PROPERTIES.join(', ')}. x, y: offset in pixels from where the layer is painted. scale, scale_x, scale_y, brightness, saturation, contrast: multipliers (1 = unchanged; a negative scale_x mirrors). ` +
        'rotation, skew_x, skew_y: degrees. opacity: 0 to 1 (multiplies the layer opacity). blur: pixels. hue: degrees of hue shift. ' +
        `With "object" (a 3D object or group id; a group turns and scales about its pivot): ${ANIM_OBJECT_PROPERTIES.join(', ')}. x, y are canvas pixels and z depth toward the viewer, rotations are absolute degrees (rotation_z clockwise), scale a multiplier, opacity 0 to 1. ` +
        `On a 3D layer without "object": ${ANIM_SCENE_PROPERTIES.join(', ')} (degrees; light_intensity 0 to 2; camera_zoom a multiplier; camera switches to the camera object with that shot number at each key, 0 the layer's own view, never blending). ` +
        'With "effect" (an effect id from set_layer_effects, or its type): any numeric setting of that effect, e.g. "progress" of reveal, "position" of shine, "offset" of gradient-overlay, "size" of outer-glow.'
    ),
  time: z.number().min(0).max(120).optional().describe('Seconds from the start of the timeline.'),
  beat: z.number().optional().describe('Instead of time: this beat of the soundtrack (0 is the first; 2.5 halfway between the third and fourth). Cuts motion to the music; see soundtrack.'),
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
          beat: z.number().optional().describe('Instead of time: a beat of the soundtrack (from 0).'),
          duration: z.number().positive().max(120).optional().describe('Seconds. Each preset has a sensible default.')
        })
      )
      .max(20)
      .optional(),
    path: PathSpec.nullable().optional(),
    pivot: z.object({ x: z.number(), y: z.number() }).nullable().optional().describe('Fixed point (canvas pixels) that scale, rotation and paths use, e.g. the hinge of a door or the base of a flower. null goes back to the middle of the artwork.'),
    parallax: z.number().min(-5).max(5).optional().describe('How strongly animate_camera moves this layer: 1 normal, 0.3 a far background, 1.8 a near foreground, 0 fixed to the frame (titles, UI).'),
    drivers: z
      .array(
        z.object({
          property: z.string().describe('The channel to drive, named as in keyframes (with object or effect for those).'),
          object: z.string().optional(),
          effect: z.string().optional(),
          expression: z
            .string()
            .max(2000)
            .nullable()
            .describe(
              'Maths computed every frame, replacing the keyed value: numbers, + - * / % ^, comparisons, a ? b : c; t (seconds), frame, fps, duration, value (the channel\'s keyed or resting value), ' +
                'beat, bar and beat_phase (0 to 1 through each beat of the soundtrack), pi; sin cos tan abs floor round fract sqrt pow min max clamp lerp smoothstep step mod noise(x, seed) wiggle(freq, amount, seed), ' +
                'and ch(\'x\') or ch(\'obj:<object id>:rotation_y\') to read another channel of this layer. Examples: "value + wiggle(2, 8)", "sin(t * 2 * pi) * 15", "ch(\'obj:arm:rotation_z\') * -0.5", "1 + (1 - beat_phase) ^ 3 * 0.15". null removes the driver.'
            )
        })
      )
      .max(100)
      .optional()
      .describe('Drivers: channels computed by an expression (procedural motion, one part following another, pulses on the beat).'),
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
          time: z.number().min(0).max(120).optional(),
          beat: z.number().optional().describe('Instead of time: a soundtrack beat (from 0).'),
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

tool('get_job', {
  title: 'Get job',
  description:
    'Reports a long-running job (render_3d, render_views, import_3d, export_3d, blender_render, blender_process, export_animation, export_frames, export_web_sidebar): status (running, done, failed, cancelled), progress in percent, and the result once done. Without id, the most recent job. wait_seconds waits for it to finish first.',
  input: {
    id: z.string().optional().describe('The job id from the call that started it. Default: the most recent job.'),
    wait_seconds: z.number().min(0).max(100).optional().describe('Wait up to this long for the job to end before answering. Default 0.')
  },
  readOnly: true,
  run: async (args) => pictured(await bridge.call<Record<string, unknown>>('get_job', args))
})

tool('cancel_job', {
  title: 'Cancel job',
  description: 'Stops a running job. Files it already wrote stay. Without id, the running job.',
  input: { id: z.string().optional() }
})

tool('export_animation', {
  title: 'Export animation',
  description:
    'Renders the animation to a file; the extension picks the format: .mp4, .webm or .gif. Every frame is encoded with its exact time, so a slow scene takes longer but comes out the same. Relative paths are resolved from the current working directory. Only export when the user asks.' + JOB_NOTE,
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
