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

3. Ask for a picture, for example "Draw a lighthouse on a cliff at sunset", or "Paint a bowl of lemons in watercolor on its own layer". Or ask for motion and design work: "Make a 5-second intro: the title flies in letter by letter, a glowing gem spins in 3D while the camera pushes in, with sparks", or "Design a glassmorphism dashboard card over an animated mesh gradient, in Space Grotesk".

## How it works

```
AI client ──stdio──▶ out/mcp/server.js ──WebSocket (127.0.0.1)──▶ sxpaint main process ──IPC──▶ canvas
```

- While sxpaint runs, it listens on `127.0.0.1` (ports 47820–47831). It writes the port, a random token and its launch command to `~/.sxpaint/bridge.json`.
- The MCP server reads that file and connects with the token.
- The bridge refuses connections that carry an `Origin` header, so web pages in a browser can't reach the canvas.
- If sxpaint isn't running, the first drawing call starts it. The server uses the launch command from `bridge.json`; in a source checkout it falls back to `node_modules/electron`. It waits up to 25 seconds for the app to open.
- Commands run one at a time. An "AI" cursor shows where the AI is working.
- When they connect, the app sends the list of tools it answers. If the MCP server is older than the app (it lacks tools the app has) or newer (it has tools the app lacks), the first tool result says so, and `get_version` reports the details. A stale server is the usual reason new tools don't show up: reconnect it in the AI client, or rebuild it with `npm run build:mcp`.
- Long work (`export_animation`, `export_frames`, `export_web_sidebar`) runs as a job. The call waits up to `wait_seconds` (default 100) and answers with the result. If the work isn't done by then, it answers `{ job, status: "running", progress }` instead, and `get_job` collects the result later. While a job runs, other drawing calls are refused with a message naming the job; `get_canvas_info`, `get_job` and `cancel_job` still answer.
- AI drawings go to the active layer. If that layer is locked, hidden or 3D, a new layer is created.
- Selections don't clip AI drawing.

## Tools

Coordinates are canvas pixels, with `(0, 0)` at the top-left. A color can be any CSS color: `"#1e88e5"`, `"#1e88e580"`, `"rgb(30 136 229)"`, `"hsl(210 80% 50% / .6)"`, `"tomato"` or `"transparent"`. Most drawing tools accept an optional `layer` (id, name, or index with 0 at the bottom) and a `label` that names the step in the user's history.

### Looking

| Tool | What it does |
| --- | --- |
| `get_canvas_info` | Returns the canvas size, document name, unsaved state, layers (with their effects, clipping, matte and generator), the user's colors and the selection. Also lists brush names, shape types, filters with their parameters, 3D objects, lighting presets, the animation vocabulary, every live effect with its settings, the looks, the generators and the fonts loaded so far. 3D objects come with an unrotated `box` and point counts in place of their outlines, profiles and paths; `geometry_3d: true` returns the points. |
| `get_version` | Reports the versions of the MCP server and the app, and any tools one has that the other lacks (`tools_missing_here`, `tools_missing_in_app`). Answered by the server itself. |
| `get_canvas_image` | Returns a PNG preview (`max_size`, default 1024) of the whole picture or of one `layer`. Transparency is shown as a checkerboard, `white` or `transparent`. With `time` (seconds) it shows that frame of the animation; with `times` (2 to 24 moments) it returns one contact sheet with every frame labeled, the quickest way to judge motion. The text part gives the scale factor between preview and canvas coordinates. |

### Drawing

| Tool | What it does |
| --- | --- |
| `draw_shapes` | Draws a batch of shapes, back to front, as one undo step. Types: `rect` (with `corner_radius`), `ellipse`, `circle`, `line`, `polyline`, `polygon` (`smooth: true` for organic curves), `path` (SVG `d`), `star` (`spikes`, `inner_r`), `regular_polygon` (`sides`), `triangle`, `right_triangle`, `diamond`, `pentagon`, `hexagon`, `heart`, `lightning`, `cloud`, `arrow` (`direction`). Each shape takes `fill` and `stroke` (a color or a linear/radial gradient), `stroke_width`, `opacity`, `rotation` (degrees), `line_cap`, `line_join`, `dash`, `blend` (including `erase`) and `shadow`. |
| `draw_svg` | Renders full SVG markup at `x, y` (optionally `width` and `height`). This is the best tool for polished illustrations and UI designs. Text can use system fonts, the app's own fonts and any font loaded with `load_font`; the fonts it names are embedded automatically. Scripts and `<foreignObject>` are stripped. |
| `draw_brush_stroke` | Paints strokes with the real brushes: `round`, `calligraphy`, `calligraphy2`, `airbrush`, `oil`, `crayon`, `marker`, `pencil`, `watercolor` and `hard`. Points are `[x, y]` or `[x, y, pressure]`. Strokes are smoothed (`smooth`) and taper at the ends (`taper`) unless pressures are given. Per-stroke `brush`, `color`, `size` and `opacity` override the call's defaults. |
| `draw_text` | Draws text at `x, y` (the top of the first line). Options: `size`, `font`, `weight` (100–900), `letter_spacing`, `color` (a color or gradient), `bold`, `italic`, `align`, `max_width` (wrapping), `line_height`, `stroke`, `stroke_width`, `rotation`, `opacity` and `shadow`. `split: "letters"`, `"words"` or `"lines"` puts each piece on its own new layer, laid out exactly as the whole text, and returns their ids for kinetic typography. |
| `fill_area` | Bucket fill at `x, y` with `tolerance` (0–100, default 15), `contiguous` and `sample_all_layers`. |
| `fill_gradient` | Fills a rectangle or `ellipse` with a linear or radial `gradient`. The default area is the whole canvas. Also takes `opacity` and `blend`. |
| `apply_filter` | Applies a filter or adjustment to the active layer. `get_canvas_info` lists the filter ids and their parameters. |
| `remove_background` | Clears edge-connected background colors on the active layer. Takes `tolerance` and `feather`. |
| `set_colors` | Sets the user's primary and secondary colors. |

### Layers

| Tool | What it does |
| --- | --- |
| `add_layer` | Adds a new transparent layer above the active one and selects it. Takes `name`, `opacity` and `blend`. |
| `update_layer` | Sets a layer's `name`, `visible`, `opacity`, `blend`, `locked` or `clip` (clipping mask: show it only inside the layer below). `select` makes it the active layer and `move_to` reorders it. |
| `duplicate_layer` | Copies a layer with its effects, animation and 3D objects, places the copy above it and selects it. Takes `name`. |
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
| `add_3d_object` | Adds a `cube`, `sphere`, `cylinder`, `cone`, `torus`, `capsule`, `pyramid`, `hemisphere`, `tube`, `gem`, `plane` (an open sheet), `star` (a star prism), `gear` (with a centre hole), `spring` (a coil), a `doodle` (extruded from `points`, with a `sharp` or `soft` `edge`), a `lathe` (a `profile` of `{x: radius, y: height}` points turned around the vertical axis: cups, vases, rings; come back down the inside for a hollow) or a `sweep` (a cross-section carried along a `path` measured from `x`, `y`, `z`: `section` `round`, `ribbon` or `square`, `stroke` wide and `thickness` thick, with `closed`, `taper`, `roll` and `twist`). Position with `x`, `y`, `z`; size with `size` or `width`/`height`/`depth`. Also takes `rotation` (degrees), `color` and `finish` (`matte`, `gloss`, `soft-plastic`, `clay`, `rubber`, `velvet`, `pearl`, `glass`, `dull-metal`, `satin-metal`, `polished-metal`, `chrome`, `glow`). `round` (pixels) softens the edges of cubes, cylinders, cones, tubes, domes and lathes and the corners of a doodle outline; `bevel` (pixels) gives a doodle an edge cut inside its outline, so the silhouette is exact and `depth` is its true thickness (keep it smaller than the thinnest part; leave it off for finely detailed logos). `deform` (`{ bend, twist, taper, axis }`) bends, twists or tapers the finished shape; a 360 degree bend closes a strip into a ring. `glow` makes the surface give off light, `opacity` makes it see-through, `pattern` (`{ kind: stripes, dots, checker, grid or zigzag, color, scale, angle, ratio }`) prints on it and `surface` (`{ kind: grain, brushed, hammered, fabric or ribbed, strength, scale }`) adds fine relief. A doodle can have `holes` (outlines cut out of it) and `exact: true`, which keeps the outline as given instead of smoothing it like a hand drawing: use it for logos and lettering. `gradient` (`{ kind: linear or radial, stops, angle }`, or `cx`, `cy`, `r` for radial) blends colors across the object in place of `color`. `visible: false` hides the object without deleting it (not drawn, no shadow, not picked or exported). `parent` puts it in a group (its `x`, `y`, `z` are then in the group's coordinates, which match the canvas while the group is at rest), `locked: true` stops it being picked on the canvas, and `name` labels it in the outliner. In place of `shape` it also takes **`text`** (3D lettering: `font` is a Google Fonts family, downloaded once and cached, or a `.ttf`, `.otf` or `.woff` path, default a heavy system sans; `weight`, `italic`, `spacing`, `line_height`, and `\n` for more lines), **`svg`** (markup or an `.svg` path: every filled shape becomes a part in its own fill colour unless `color` is given, holes kept, strokes left out) or **`image`** (a PNG, JPEG or WebP path, traced: `channel` `alpha`, `dark` or `light`, `threshold`, `tolerance`). These fit the result to `size`, centre it on `x`, `y`, make it `depth` thick with an optional `bevel`, and put several parts in a group; the answer gives the `id`, `kind` (`group` or `object`), `parts` and anything `left_out`. Returns the object's `id`, its settings and an unrotated `box`; outlines, profiles and paths come back as point counts unless `geometry: true`. Objects with modifiers also list `modifiers` (each step with its `id`) and `modifier_issues` when a step couldn't run. |
| `update_3d_object` | Changes any of the fields above for the object with `id`, and answers like `add_3d_object`. An object from `add_curve` takes a new `curve: { points }` and is rebuilt along it. `parent: null` takes an object out of its group; changing `parent` keeps it where it is on screen. With a group's `id` it moves the group's pivot (`x`, `y`, `z`), turns it (`rotation`), sizes it (`scale`, 1 = as grouped) and sets `visible`, `locked`, `name` and `parent`. |
| `remove_3d_object` | Deletes the object, group (with its contents) or light with `id`. |
| `add_modifier` | Adds a non-destructive step to the modifier stack of the object `id`. `kind`: `boolean` (`operation` `difference`, `union` or `intersect` with the object or group `object`, which is hidden unless `hide_object: false`), `array` (`count` copies: `mode` `linear` by `offset`, `radial` around `axis` through `center` over `angle`, or `curve` along `path`), `mirror` (`axes`, through `center`, so half a shape mirrors into a whole one), `solidify` (a `thickness` wall grown inward; an open surface gets a rim), `subdivision` (`levels` of smoothing that pull inward like Blender's; `sharp` keeps edges above that angle creased) or `bevel` (rounds sharp edges by `width`). Vectors are pixels in the object's own axes (x right, y down, z toward the viewer). Or a `recipe`: `coin-edge` (a milled rim: a hidden groove cutter with a radial array, cut from a round object; `count`, `depth`), `engrave` (the artwork `object`, such as a group from `add_3d_object { svg }`, fitted to the face that shows most and cut `depth` in; `fit` sets its share of the face) or `emboss` (the same, raised by `height`). `index` places the step (0 first). Returns the stack, any helper objects `created`, and `modifier_issues`. |
| `update_modifier` | Changes the step `modifier` of the object `id`: any `add_modifier` field except `kind`, `enabled: false` to turn it off, `index` to move it. |
| `remove_modifier` | Removes the step `modifier` from the object `id`. A hidden object a boolean used is shown again unless another step still uses it. |
| `add_curve` | Adds an object made from a Bézier curve: `points` (canvas pixels, each with optional `z` and `in`/`out` handles measured from the point; a span without handles is straight). `as: shape` (default) extrudes the closed outline like a doodle (`depth`, `bevel`, `edge`); `as: path` carries a cross-section along it like a sweep (`section`, `stroke`, `thickness`, `closed`). Takes the look fields of `add_3d_object`, keeps the curve for editing and answers like `add_3d_object`. |
| `group_3d_objects` | Puts the objects and groups in `ids` (one 3D layer) in a new group named `name`. Nothing moves on screen; the group turns about the middle of its contents. Groups nest, and `animate_layer` keyframes with `object` set to a group id animate it as one. Returns the group with its `children` and on-screen `box`. |
| `ungroup_3d` | Dissolves the group `id`; its contents go to its parent and stay where they are on screen (the group's turn and scale move into them). |
| `add_3d_light` | Adds a light to the active 3D layer, on top of its preset: `point`, `spot` (a cone toward `target`, with `angle` and `blend`), `area` (a soft `width` by `height` panel facing `target`) or `sun` (parallel light from `x`, `y`, `z` toward `target`). Also takes `color`, `power` (1 is about the Studio key light), `radius` (bigger is softer shadows in a high-quality render), `shadows` and `visible`. Area lights don't cast shadows yet. Light strength doesn't change with the camera lens. |
| `update_3d_light` | Changes any field of the light `id`, its `kind` included. |
| `set_3d_view` | Moves the active 3D layer's camera: `yaw` and `pitch` (degrees around the canvas middle), `zoom`, `pan_x` and `pan_y` (pixels), `lens` (mm, 8 to 2000; 48 is the default, 1000+ is near orthographic, and the canvas plane stays framed the same) and `roll`. `reset: true` goes back to the flat view first. Objects don't move; only what is seen does. |
| `set_3d_lighting` | Picks a lighting `preset` (`get_canvas_info` lists them; `None` leaves only light objects and the HDRI), plus an optional `direction` and `intensity`. `Softbox`, `Product`, `Candy`, `Golden`, `Moon` and `Stage` are soft studio setups with a rim light and clean reflections. `shadows: false` leaves out the shadow on the canvas, for cut-out assets. `hdri` (`{ path, rotation, intensity, background }`) lights the scene and its reflections from an `.hdr` or `.exr` picture of real surroundings in place of the preset's own; `background: true` draws it behind the objects; `null` removes it. Fields left out stay as they are; returns the lighting in force. `get_canvas_info` reports it as `lighting_3d`, with `groups_3d`, `lights_3d` and `view_3d`. |
| `set_3d_render` | Sets how the active 3D layer is rendered. `quality: high` (the default for new 3D layers) averages many passes: soft shadows between parts, contact shading where parts meet, a soft shadow on the canvas and a halo around glowing parts. `standard` is one fast pass. Tune it with `samples`, `contact`, `softness`, `shadow`, `bloom` and `bloom_radius`. Projects saved before high quality existed keep the standard render until you change it. For both qualities, `view` picks how light becomes screen color: `neutral` (the default, true to picked colors), `agx` (filmic: very bright parts keep their color instead of clipping to white) or `standard` (no curve). `exposure` adds stops of light on top of the lighting preset (1 doubles it). |

### Animation

Everything animates on one timeline (default 5 s at 30 fps, looping): layers, 3D objects, 3D lights and camera, the settings of live effects, and a camera over the whole picture. `get_canvas_info` returns the timeline, every animated layer, and the names of the properties, loops, presets and easings.

| Tool | What it does |
| --- | --- |
| `animate_layer` | Animates a `layer` (or several `layers`, each starting `stagger` seconds after the last) in a single undo step. **`keyframes`**: `{ property, time, value, easing }`. Layer properties are `x`, `y` (pixels from where the layer is painted), `scale`, `scale_x`, `scale_y` (multipliers; a negative `scale_x` mirrors), `rotation`, `skew_x`, `skew_y` (degrees), `opacity` (0–1), `blur` (pixels), `hue` (degrees), and `brightness`, `saturation` and `contrast` (multipliers). Add `object` (a 3D object id) to key that object's `x`, `y`, `z`, `rotation_x`, `rotation_y`, `rotation_z`, `scale` or `opacity`. On a 3D layer you can also key `light_direction`, `light_intensity`, `camera_yaw`, `camera_pitch` and `camera_zoom`. Add `effect` (an effect id or type) to key any numeric setting of a live effect, such as a reveal's `progress` or a shine's `position`. **`easing`** shapes the motion to the next keyframe: `linear`, `ease-in`, `ease-out`, `ease-in-out`, `hold`, the back, expo, quart and circ curves, `snap`, `elastic-in`, `elastic-out`, `bounce-in`, `bounce-out`, four springs, or `cubic-bezier(x1, y1, x2, y2)`. **`loops`**: seamless repeating motion (`drift` with `direction`, `wave`, `float`, `sway`, `pulse`, `spin`, `hue`, `flicker`, `shake`, `shimmer`, `wiggle` (organic wandering), `orbit`, `oscillate` (any property with a sine, triangle, square, saw or bounce wave), and `turntable` for 3D layers), each with `cycles` or `turns` per timeline and an `offset`. **`presets`**: `{ name, time, duration }` for 36 entrances, exits and emphasis moves such as `fade-in`, `rise`, `zoom-in`, `elastic-in`, `flip-in`, `skew-in`, `stretch-in`, `zoom-out`, `fold`, `jello`, `rubber-band`, `tada` and `glow-pulse`. **`path`**: a motion path (`d`, or `points` with `closed`) that the layer or an `object` travels along, from `start` to `end` with an `easing`, or for `cycles` laps; `orient` turns it to face the direction of travel. Also takes `pivot` (`{x, y}`, a fixed hinge for scale and rotation), `parallax` (how strongly the camera moves this layer), `clear` and `tile`. |
| `animate_camera` | Keyframes the camera over the whole picture: `x`, `y` (pan), `zoom` and `rotation`. Each layer follows it by its `parallax` (far 0.2–0.5, near 1.5–2, titles 0), which gives real depth. |
| `set_timeline` | Sets `duration`, `fps` and `loop`. `show` opens or closes the timeline, `time` moves the playhead and `play` starts or stops the preview. |
| `export_animation` | Renders `.mp4`, `.webm` or `.gif` (from the extension). Takes `scale`, `repeat` (video) and `transparent` (GIF). Video records in real time. |
| `export_frames` | Writes the animation as numbered PNG frames (`mode: "sequence"`) or one sprite sheet with a JSON file describing its grid (`mode: "sprite-sheet"`), transparent by default. Takes `scale`, `fps`, `columns` and `name`. |
| `get_job` | Reports a job: `status` (running, done, failed, cancelled), `progress` in percent, a `note` such as "frame 40 of 120", and the `result` once done. Without `id`, the most recent job. `wait_seconds` (up to 100) waits for it to end first. |
| `cancel_job` | Stops a running job (without `id`, the running one). Files already written stay. |

`export_animation`, `export_frames` and `export_web_sidebar` run as jobs and take `wait_seconds` (how long to wait for the result, default 100) and `background: true` (answer at once with the job id).

### Live effects and generators

| Tool | What it does |
| --- | --- |
| `set_layer_effects` | Live, non-destructive effects on a layer, applied in order and included in exports. `add` takes `{ type, …settings }`, `update` takes `{ id, …settings }`, and `remove`, `clear` and `look` are also available. Types: `drop-shadow`, `outer-glow`, `inner-shadow`, `inner-glow`, `long-shadow`, `stroke`, `color-overlay`, `gradient-overlay`, `shine`, `bloom`, `chromatic`, `glitch`, `noise`, `scanlines`, `pixelate`, `reflection`, `reveal` (wipe, iris, split, blinds, clock, diagonal), `backdrop-blur` (frosted glass) and `motion-blur`. Looks are ready-made stacks: `neon`, `soft-shadow`, `glass`, `sticker`, `gold`, `chrome`, `glitch`, `retro`, `dreamy`, `hologram` and `embossed`. It also sets masking: `clip`, and `matte` (`{ layer, mode }`, a track matte: the layer shows only where the matte layer has pixels, or where it is bright with `luma`; the matte layer hides itself and can be animated). Returns the effects with their ids, for keyframing. |
| `add_generator_layer` | Adds a layer that draws itself every frame and loops seamlessly: `particles` (`style`: snow, rain, sparks, embers, confetti, stars, bokeh, fireflies, bubbles, dust, hearts, petals), `mesh-gradient`, `grid` (synthwave floor and sun), `rays` (sunburst), `starfield` (warp), `waves` and `code-rain`. Put other settings in `settings`; `get_canvas_info` lists them. |
| `update_generator` | Changes a generator's `settings`, or `bake: true` keeps its current frame as ordinary pixels. |

### Fonts

| Tool | What it does |
| --- | --- |
| `load_font` | Makes a font available to `draw_text` and `draw_svg`: any Google Fonts `family` (with `weights` and `italic`), downloaded once by the app and cached in its data folder, or a font file at `path`. Only the family name is sent to Google. |

### Web export

| Tool | What it does |
| --- | --- |
| `export_web_sidebar` | Writes a navigation sidebar for a website into `folder`: `index.html` (a working preview with install steps), `sidebar.css`, `sidebar.js` and an `icons` folder. Each of `items` is `{ layer or layers, label, href, active, panel, motion }`; `panel` is `{ title, links: [{ label, href, note }] }` and makes the item open a tray of sub-links beside the bar instead of leaving the page. Without `items`, every visible layer that isn't a background becomes a link, in the order the layers are arranged on the canvas. Each icon is rendered frame by frame into a sprite sheet, so 3D objects keep their lighting and move when the visitor hovers. `motion`: `auto` (an animated layer plays one loop of the timeline, other 3D icons rock from side to side), `wobble`, `spin` or `still`. `socials` is a second list (`{ layer or layers, label, href, motion }`) for a row of social icons to paste into the site's footer; `index.html` shows the block. `lean` tips every 3D icon toward the viewer by that many degrees in every frame, so a glossy icon keeps its color through a full spin. Each link lights up in the main color of its own icon. Also takes `title`, `accent`, `icon_size` (default 128), `frames` (default 36), `straighten` (one viewing angle for every 3D icon, default true) and `side`. The bar has light and dark themes with an animated switch, collapses to an icon rail and needs no libraries. |

To prepare the canvas, give each link's icon its own layer. `add_3d_object` adds to the active layer when it is a 3D layer, so select a 2D layer first to start a new one, then name the new layer after its link.

### History and files

| Tool | What it does |
| --- | --- |
| `undo`, `redo` | Steps back or forward through history (`steps`, default 1). The result lists what changed. |
| `save_image` | Writes `.png`, `.jpg`, `.webp`, `.bmp` or `.sxp` (a project that keeps layers, 3D and animation). Relative paths are resolved from the AI client's working directory. An untitled picture adopts the saved file as its document. |
| `open_image` | Opens an image or `.sxp` file. `as_layer: true` adds it as a layer at `x, y` (optionally scaled to `width`/`height`) instead of replacing the picture. If the current picture has unsaved changes, the call fails unless `discard_unsaved: true`. An AI should only send that after the user agrees. |

## Troubleshooting

- **"sxpaint is not running and could not be started automatically."** Open the app once by hand. That writes `~/.sxpaint/bridge.json`, including the command used to reopen it.
- **The status bar doesn't show your AI.** Restart the AI client after adding the server, and check that `out/mcp/server.js` exists.
- **Logs.** The server writes to stderr only, prefixed with `[sxpaint-mcp]`. Most clients show this in their MCP log view.
