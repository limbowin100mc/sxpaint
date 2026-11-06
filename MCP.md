# Drawing with AI (MCP)

sxpaint includes an [MCP](https://modelcontextprotocol.io) server, so Claude Code, Claude Desktop, Cursor or any other MCP client can draw on your canvas while you watch. Every AI change appears in the History panel tagged **AI**, and you can undo any of it.

## Set up

1. Build the server once (it is also built by `npm run build`):

   ```sh
   npm install
   npm run build:mcp
   ```

   This writes a single self-contained file, `out/mcp/server.js`.

2. Add it to your AI tool.

   **Claude Code**

   ```sh
   claude mcp add sxpaint -- node "C:\path\to\sxpaint\out\mcp\server.js"
   ```

   **Claude Desktop, Cursor and other MCP clients.** Add this to the client's MCP config. In Claude Desktop, open Settings, then Developer, then Edit config.

   ```json
   {
     "mcpServers": {
       "sxpaint": {
         "command": "node",
         "args": ["C:\\path\\to\\sxpaint\\out\\mcp\\server.js"]
       }
     }
   }
   ```

   In the app, **AI → Connect an AI** (or the button at the right of the status bar) shows both snippets with your real path already filled in.

3. Ask for a picture, for example "Draw a lighthouse on a cliff at sunset", or "Paint a bowl of lemons in watercolor on its own layer".

## How it works

```
AI client ──stdio──▶ out/mcp/server.js ──WebSocket (127.0.0.1)──▶ sxpaint main process ──IPC──▶ canvas
```

- While sxpaint runs, it listens on `127.0.0.1` (ports 47820–47831). It writes the port, a random token and its launch command to `~/.sxpaint/bridge.json`.
- The MCP server reads that file and connects with the token.
- The bridge refuses connections that carry an `Origin` header, so web pages in a browser can't reach the canvas.
- If sxpaint isn't running, the first drawing call starts it. The server uses the launch command from `bridge.json`; in a source checkout it falls back to `node_modules/electron`. It waits up to 25 seconds for the app to open.
- Commands run one at a time. An "AI" cursor shows where the AI is working.
- AI drawings go to the active layer. If that layer is locked, hidden or 3D, a new layer is created.
- Selections don't clip AI drawing.

## Tools

Coordinates are canvas pixels, with `(0, 0)` at the top-left. A color can be any CSS color: `"#1e88e5"`, `"#1e88e580"`, `"rgb(30 136 229)"`, `"hsl(210 80% 50% / .6)"`, `"tomato"` or `"transparent"`. Most drawing tools accept an optional `layer` (id, name, or index with 0 at the bottom) and a `label` that names the step in the user's history.

### Looking

| Tool | What it does |
| --- | --- |
| `get_canvas_info` | Returns the canvas size, document name, unsaved state, layers, the user's colors and the selection. Also lists brush names, shape types, filters with their parameters, 3D objects and lighting presets. |
| `get_canvas_image` | Returns a PNG preview (`max_size`, default 1024) of the whole picture or of one `layer`. Transparency is shown as a checkerboard, `white` or `transparent`. The text part gives the scale factor between preview and canvas coordinates. |

### Drawing

| Tool | What it does |
| --- | --- |
| `draw_shapes` | Draws a batch of shapes, back to front, as one undo step. Types: `rect` (with `corner_radius`), `ellipse`, `circle`, `line`, `polyline`, `polygon` (`smooth: true` for organic curves), `path` (SVG `d`), `star` (`spikes`, `inner_r`), `regular_polygon` (`sides`), `triangle`, `right_triangle`, `diamond`, `pentagon`, `hexagon`, `heart`, `lightning`, `cloud`, `arrow` (`direction`). Each shape takes `fill` and `stroke` (a color or a linear/radial gradient), `stroke_width`, `opacity`, `rotation` (degrees), `line_cap`, `line_join`, `dash`, `blend` (including `erase`) and `shadow`. |
| `draw_svg` | Renders full SVG markup at `x, y` (optionally `width` and `height`). This is the best tool for polished illustrations. Scripts and `<foreignObject>` are stripped. |
| `draw_brush_stroke` | Paints strokes with the real brushes: `round`, `calligraphy`, `calligraphy2`, `airbrush`, `oil`, `crayon`, `marker`, `pencil`, `watercolor` and `hard`. Points are `[x, y]` or `[x, y, pressure]`. Strokes are smoothed (`smooth`) and taper at the ends (`taper`) unless pressures are given. Per-stroke `brush`, `color`, `size` and `opacity` override the call's defaults. |
| `draw_text` | Draws text at `x, y` (the top of the first line). Options: `size`, `font`, `color` (a color or gradient), `bold`, `italic`, `align`, `max_width` (wrapping), `line_height`, `stroke`, `stroke_width`, `rotation`, `opacity` and `shadow`. |
| `fill_area` | Bucket fill at `x, y` with `tolerance` (0–100, default 15), `contiguous` and `sample_all_layers`. |
| `fill_gradient` | Fills a rectangle or `ellipse` with a linear or radial `gradient`. The default area is the whole canvas. Also takes `opacity` and `blend`. |
| `apply_filter` | Applies a filter or adjustment to the active layer. `get_canvas_info` lists the filter ids and their parameters. |
| `remove_background` | Clears edge-connected background colors on the active layer. Takes `tolerance` and `feather`. |
| `set_colors` | Sets the user's primary and secondary colors. |

### Layers

| Tool | What it does |
| --- | --- |
| `add_layer` | Adds a new transparent layer above the active one and selects it. Takes `name`, `opacity` and `blend`. |
| `update_layer` | Sets a layer's `name`, `visible`, `opacity`, `blend` or `locked`. `select` makes it the active layer and `move_to` reorders it. |
| `delete_layer` | Deletes a layer. |
| `merge_down` | Merges a layer into the layer below it. |
| `clear_layer` | Erases a layer to transparent, or fills it with `color`. |

### Canvas

| Tool | What it does |
| --- | --- |
| `new_canvas` | Replaces the picture with a blank `width × height` canvas. `background` sets its color. This is undoable. |
| `transform_image` | `rotate_cw`, `rotate_ccw`, `rotate_180`, `flip_horizontal` or `flip_vertical`. |
| `resize_image` | Scales the whole image. Give `width`/`height` or `scale_percent`. Also takes `keep_aspect`, `skew_x` and `skew_y`. |
| `resize_canvas` | Changes the canvas size without scaling the picture. `anchor` sets where the picture sits, and `background` colors the new space. |
| `crop` | Crops to `x, y, width, height`. |

### 3D

| Tool | What it does |
| --- | --- |
| `add_3d_object` | Adds a `cube`, `sphere`, `cylinder`, `cone`, `torus`, `capsule`, `pyramid`, `hemisphere`, `tube`, `gem` or `doodle` (extruded from `points`, with a `sharp` or `soft` `edge`). Position with `x`, `y`, `z`; size with `size` or `width`/`height`/`depth`. Also takes `rotation` (degrees), `color` and `finish` (`matte`, `gloss`, `dull-metal`, `polished-metal`). Returns an `id`. |
| `update_3d_object` | Changes any of the fields above for the object with `id`. |
| `remove_3d_object` | Deletes the object with `id`. |
| `set_3d_lighting` | Picks a lighting `preset` (`get_canvas_info` lists them), plus an optional `direction` and `intensity`. |

### History and files

| Tool | What it does |
| --- | --- |
| `undo`, `redo` | Steps back or forward through history (`steps`, default 1). The result lists what changed. |
| `save_image` | Writes `.png`, `.jpg`, `.webp`, `.bmp` or `.sxp` (a project that keeps layers and 3D). Relative paths are resolved from the AI client's working directory. An untitled picture adopts the saved file as its document. |
| `open_image` | Opens an image or `.sxp` file. `as_layer: true` adds it as a layer at `x, y` (optionally scaled to `width`/`height`) instead of replacing the picture. If the current picture has unsaved changes, the call fails unless `discard_unsaved: true`. An AI should only send that after the user agrees. |

## Troubleshooting

- **"sxpaint is not running and could not be started automatically."** Open the app once by hand. That writes `~/.sxpaint/bridge.json`, including the command used to reopen it.
- **The status bar doesn't show your AI.** Restart the AI client after adding the server, and check that `out/mcp/server.js` exists.
- **Logs.** The server writes to stderr only, prefixed with `[sxpaint-mcp]`. Most clients show this in their MCP log view.
