# sxpaint

A desktop paint studio with 2D raster layers, Paint 3D–style 3D objects, and a built-in [MCP](https://modelcontextprotocol.io) server. That last part means any AI (Claude Code, Claude Desktop, Cursor and others) can draw on your canvas while you watch.

![sxpaint icon](resources/icon.png)

## Run it

```sh
npm install
npm run dev          # development, with hot reload
npm run build        # production build of the app and the MCP server
npm start            # run the production build
npm run dist         # package an installer into release/
npm test             # unit tests (no app needed)
npm run test:e2e     # end-to-end tests in a private copy of the app, with golden images
```

`npm run test:e2e` builds the app into `.test/build`, starts it with its own home folder in `.test/home` (so your own sxpaint, its settings and your MCP session are untouched), and drives it over the AI bridge. A window of the test copy opens while it runs. Add `-- --no-build` to reuse the last build, `-- --only <name>` to run some checks, and `-- --update` to rewrite `tests/golden/*.png` after a change that is meant to alter the pictures. Look at the new images in `.test/actual` before accepting them.

## Draw with an AI from your terminal

Build once with `npm run build`, then register the MCP server with Claude Code:

```sh
claude mcp add sxpaint -- node "C:\Users\sxset\Desktop\sxpaint\out\mcp\server.js"
```

Start `claude` and ask it to draw, for example "draw a lighthouse on a cliff at sunset". sxpaint opens by itself if it isn't running.

While the AI works you'll see:
- its own cursor on the canvas, labelled with what it's doing;
- every step it takes listed in History, tagged **AI**, and each one can be undone;
- whatever it draws, re-checked by the AI itself through `get_canvas_image`.

For Claude Desktop, Cursor and other clients, see **AI → Connect an AI** in the app or [MCP.md](MCP.md). That covers all 53 tools: shapes, SVG, real brush strokes, text and fonts, fills, gradients, filters, layers, live effects, generators, 3D objects, modifiers (booleans, arrays, bevels), curves, 3D text, SVG and picture tracing, lighting, animation of everything, the camera, undo, save and open, and video, GIF, PNG-sequence and sprite-sheet export.

Ask it to animate, too: "make the clouds drift, ripple the sea and pop the title in", or "fly the title in letter by letter, spin the gem in 3D and push the camera in". It adds keyframes, loops and paths you can edit on the timeline.

## Features

**Photo edit**
- Drop a photo onto the canvas (or use Photo edit ▸ Open a photo) and every object in it is found, named and cut out. Hold Shift while dropping to insert the image into the current picture instead.
- The Segments tab lists the results, grouped by name. Hover a row to see it highlighted on the canvas, click to select it, double-click to rename it.
- Each segment can be saved as a transparent PNG or copied to its own layer; Download all saves every segment to a folder.
- Lettering is read and listed as text segments.
- It runs entirely on your machine (SAM 2.1 for the masks, Florence-2 for the names), on the GPU through DirectML on Windows and on the CPU elsewhere. The models (about 1.25 GB) download once on first use into the app's data folder; nothing is uploaded.

**Painting**
- Pencil (pixel-exact).
- Nine brushes: round, calligraphy ×2, airbrush, oil, crayon, marker, natural pencil and watercolor. Each has real texture and wet edges, plus pen pressure and smoothing.
- An eraser that erases to transparency, or to the secondary color on the paper background.
- Fill with tolerance, contiguous and all-layers options.
- Linear and radial gradients.
- A color picker with a live loupe.

**Shapes**
- 23 Paint shapes: line, curve, rectangles, ovals, polygon, triangles, arrows, stars, callouts, heart and lightning.
- Shapes stay editable after you draw them: move, resize, rotate, bend curves, and restyle them live.
- Outlines can be solid, dashed or dotted, or drawn with any brush (crayon, marker, oil, pencil, watercolor).

**Selections**
- Rectangle, free-form and magic wand selections, with add, subtract and intersect modes.
- Selected pixels can be moved, scaled, rotated or flipped.
- Transparent selection; cut, copy and paste with the system clipboard; paste as a new layer; crop to selection.

**Text**
- Typed directly on the canvas, in a choice of 18 fonts (the bundled ones plus common system fonts).
- Bold, italic, underline, strikethrough, alignment and an optional background fill.

**Layers**
- Add, duplicate, delete and reorder layers by dragging.
- Merge down, flatten, opacity, 16 blend modes, lock, hide and rename.
- The background layer behaves like paper, as in Paint.

**3D**
- Cube, sphere, cylinder, cone, torus, capsule, pyramid, hemisphere, tube and gem.
- 3D doodles: draw an outline and it extrudes, with sharp or soft edges. Through MCP a doodle can also have holes, keep an exact outline (for logos) and carry a color gradient.
- High-quality render (on by default for new 3D layers; 3D panel ▸ Render): soft shadows between parts, contact shading, a soft shadow on the canvas and a halo around glowing parts. You see a quick preview while you work and the full render a moment after you stop.
- Rounded edges on cubes, cylinders, cones, tubes and domes, plus lathes (a profile turned around an axis) and sweeps (ribbons, tubes and bars along a path) through MCP. Any shape can be bent, twisted or tapered.
- Thirteen finishes, from soft plastic, clay, velvet, pearl and glass to satin metal, chrome and glow, with patterns, surface relief and opacity. Six soft studio lighting setups with rim light.
- Paint 3D–style handles to spin, turn, tilt, push depth and scale.
- Four finishes: matte, gloss, dull metal and polished metal. Seven lighting presets and soft shadows.
- 3D view (orbit), Make 2D, and export as .glb.
- Groups that move, turn, scale and animate as one, nested as deep as you like, in an outliner with fold, hide and lock. Ctrl+G groups, Ctrl+Shift+G ungroups, double-click goes into a group, Ctrl+click picks one part, Shift+click adds to the selection. Ctrl snaps moves and scaling.
- Light objects (point, spot, soft area panels and sun) on top of any preset, or alone with the `None` preset. HDRI lighting from an .hdr or .exr file, with turn, strength and an optional background.
- Camera lens (wide angle to near orthographic), zoom, pan (Shift-drag in 3D view) and roll, with a one-click reset to the flat view.

**Motion (animation)**
- A timeline docked under the canvas, like Figma Motion: open it with the **Motion** button in the status bar, Motion ▸ Motion timeline, or Ctrl+Shift+M. Shift+Space plays and pauses.
- Every layer animates. Keyframe Move X/Y, Scale, Scale X/Y, Rotation, Skew X/Y, Opacity, Blur, Hue shift, Brightness, Saturation and Contrast with the diamond buttons in the Motion panel; drag keyframes on the timeline to retime them.
- 3D keyframes: each object's position, depth, tilt, turn, spin, scale and opacity, plus the layer's light direction and intensity and its camera orbit, height and zoom. Moving an object with the 3D handles while it is animated (or with Auto-key on) records a keyframe.
- Motion paths: draw a route on the canvas (Motion panel ▸ Motion path ▸ Draw path) for a layer or a 3D object. It can turn to face the direction of travel, and a closed route loops.
- A camera over the whole picture with pan, zoom and roll keyframes. Each layer has a Parallax setting, so far layers drift slowly and titles can stay put.
- A fixed pivot for hinges and swings.
- Easing on the line between two keyframes: linear, ease in/out, back (overshoot), expo, quart, circ, snap, elastic, bounce, hold, four springs (gentle, quick, bouncy, slow), or a custom curve you drag.
- Loops for animated backgrounds: drift (scrolls and tiles seamlessly), waves, float, sway, pulse, spin, hue cycle, flicker, shake, shimmer, wiggle, orbit, oscillate (any property with a sine, triangle, square, saw or bounce wave), and a turntable that spins 3D objects. Their cycles are whole numbers, so every loop ends exactly where it began.
- 36 one-click animations that write keyframes, among them fade, slide, pop, drop, rise, spin, blur, zoom, elastic, flip, unfold, swing, speed and squash-and-stretch entrances and exits, and bounce, wiggle, heartbeat, jello, rubber band, tada, flash, head shake and glow pulse.
- Auto-key records changes as keyframes. Drag the round grip under a layer's artwork to move it right on the canvas.
- You can keep painting while the timeline is open: strokes land under the cursor even on a layer that's moved.
- Export to MP4, WebM or animated GIF at full, half or quarter size. Through MCP also as a PNG sequence or a sprite sheet with a JSON description.

**Live effects (the Effects tab)**
- Non-destructive effects that stay editable, stack in order and show up in every export: drop shadow, outer glow, inner shadow, inner glow, long shadow, stroke, color overlay, gradient overlay (linear, radial or conic), shine sweep, bloom, chromatic split, glitch, film grain, scanlines, pixelate, reflection, reveal (wipe, iris, split, blinds, clock, diagonal), frosted glass and motion blur.
- Every numeric setting can be keyframed: wipe a title in by keying Reveal progress, sweep a shine across a button, pulse a glow.
- Looks add a ready-made stack in one click: neon, soft shadow, glass, sticker, gold, chrome, glitch, retro, dreamy, hologram and embossed.
- Masking: clip a layer to the one below (Ctrl+Alt+G), or give it a track matte, another layer whose alpha or brightness decides where it shows; the matte can be animated.

**Animated backgrounds**
- Layers ▸ New animated background… opens a gallery with live previews. Each background draws itself every frame and loops seamlessly: 12 kinds of particles (snow, rain, sparks, embers, confetti, stars, bokeh, fireflies, bubbles, dust, hearts, petals), a mesh gradient, a synthwave grid with a sun, a sunburst, a warp starfield, layered waves and code rain. Their settings live in the Effects tab.

**Fonts**
- Add any Google Fonts family or a font file from the Text tool (the + beside the font list). Downloaded fonts are cached for offline use and also work in AI drawings, including SVG. Only the family name is sent, to fonts.googleapis.com.

**Web sidebar**
- File ▸ Export web sidebar turns the picture into a navigation bar for a website. Each layer becomes one link, and its artwork (3D objects included) becomes the link's icon.
- Icons are rendered frame by frame, so 3D icons keep their lighting and rock or spin when a visitor points at them. A layer animated in Motion plays its own animation instead.
- You get a folder with `index.html` (a working preview that also lists the install steps), `sidebar.css`, `sidebar.js` and the icons. It uses no libraries.
- Each link lights up in the main color of its own icon, and one highlight glides between the links as the pointer moves.
- A link can have a panel: a tray of its own links that swings out from under the bar when the link is pressed. In the dialog, the panel button beside a link opens a box for them, one per line.
- A layer can instead become a social icon for the site's footer (the @ button in the dialog). Those are written as their own block of markup, shown in `index.html`.
- The bar has light and dark themes that follow the visitor's system setting, collapses to a rail of icons, and becomes that rail on phones. Its theme button spreads the new theme across the page.

**Image**
- Crop tool, resize and skew, canvas size with anchor.
- Rotate and flip.
- Background removal.

**Adjust and Effects**
- 24 filters with live preview, among them levels, hue and saturation, temperature, Gaussian and motion blur, sharpen, oil paint, halftone, glow and chromatic aberration.

**History**
- Undo and redo for everything (up to 300 steps).
- A History panel with a slider to step back through your edits.

**Files**
- The native `.sxp` format keeps layers, 3D scenes and animation.
- Opens PNG, JPEG, WebP, GIF, BMP, SVG, ICO and AVIF; exports PNG, JPEG, WebP and BMP, animations as MP4, WebM and GIF, and a sidebar for websites as HTML, CSS and JavaScript.
- Drag and drop and recent files.

**Workspace**
- Rulers, gridlines, a pixel grid when zoomed in, zoom from 2% to 6400%, and Space-drag to pan.
- Dark and light themes.
- A command palette (Ctrl+K) and keyboard shortcuts for everything (Ctrl+/ lists them).

## Why Electron

sxpaint ships Chromium, so painting performance is the same on every OS. You get the GPU-backed canvas, WebGL for 3D, pointer events with pen pressure, and coalesced input for smooth strokes. The app, the AI bridge and the MCP server all share one TypeScript codebase. Tauri would make a smaller download, but on macOS and Linux it relies on the system WebView, whose canvas and WebGL performance varies.

## Project layout

```
src/main/        Electron main process, file I/O, the local AI bridge (WebSocket, token-protected)
src/preload/     the window.sxpaint API exposed to the renderer
src/mcp/         the MCP server (bundled to out/mcp/server.js)
src/renderer/    the app UI (React) and the engine:
  engine/        editor, layers, history, brushes, shapes, selection, filters, file formats, AI executor
  engine/tools/  one file per tool
  three/         3D layers (three.js)
  motion/        animation: keyframes, easing, loops, motion paths, the camera, the timeline, video and GIF export
  fx/            live effects, looks, masking, generator layers and the compositor that draws them
  ui/            panels, dialogs, menus and the component kit
tests/unit/      unit tests (npm test)
tests/e2e/       end-to-end harness: a private copy of the app driven over the bridge (npm run test:e2e)
tests/golden/    reference pictures for the end-to-end checks
DESIGN.md        the design system and the reasoning behind it
MCP.md           MCP setup and tool reference
ROADMAP-3D.md    the plan for Blender-level 3D, phase by phase
```

## Security

The AI bridge only listens on `127.0.0.1`. It needs a random token stored in `~/.sxpaint/bridge.json`, and it refuses any connection that sends a browser `Origin` header, so websites can't reach your canvas.
