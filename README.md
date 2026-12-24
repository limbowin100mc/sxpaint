# sxpaint

A desktop paint studio with 2D raster layers, Paint 3D–style 3D objects, and a built-in [MCP](https://modelcontextprotocol.io) server. That last part means any AI (Claude Code, Claude Desktop, Cursor and others) can draw on your canvas while you watch.

![sxpaint icon](resources/icon.png)

## Run it

```sh
npm install
npm run dev          # development, with hot reload
npm run build        # production build of the app, the MCP server and the native core
npm run build:native # just the native core (needs Visual Studio's C++ tools; skipped without them)
npm start            # run the production build
npm run dist         # package an installer into release/
npm test             # unit tests (no app needed)
npm run test:e2e     # end-to-end tests in a private copy of the app, with golden images
```

`npm run test:e2e` builds the app into `.test/build`, starts it with its own home folder in `.test/home` (so your own sxpaint, its settings and your MCP session are untouched), and drives it over the AI bridge. A window of the test copy opens while it runs. Add `-- --no-build` to reuse the last build, `-- --only <name>` to run some checks, and `-- --update` to rewrite `tests/golden/*.png` after a change that is meant to alter the pictures. Look at the new images in `.test/actual` before accepting them.

`node tests/perf/desktop.mjs --out result.json` measures whether the computer stays usable while sxpaint renders, bakes and edits materials: how long other programs wait for the graphics card, how long sxpaint's own window stands still, and the desktop's frame rate. `--report result.json` compares the runs with the goals.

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

For Claude Desktop, Cursor and other clients, see **AI → Connect an AI** in the app or [MCP.md](MCP.md). That covers all 97 tools: shapes, SVG, real brush strokes, text and fonts, fills, gradients, filters, layers, live effects, generators, 3D objects, modifiers (booleans, arrays, bevels), geometry nodes, curves, 3D text, SVG and picture tracing, physical materials, procedural textures and material nodes, path-traced rendering with passes and batch variants, model import and export, an asset library, a Blender bridge, UV unwrapping, layered 3D painting and baking, edit mode and sculpting, smooth surfaces through curves, doors and hoods cut on hinges, a reflection check, shape keys, rigs with auto-rigging, IK and motion capture, clips and a pose library, constraints and drivers, a soundtrack with beat detection, a video sequence editor (clips on tracks, trims, splits, transitions and mixed sound), rigid-body physics baked to keyframes, 3D particles, scatter, 2D layers as cards in 3D, 3D print checks, web components, batches of calls as one undo step, lighting, animation of everything, the camera, undo, save and open, and video, GIF, PNG-sequence and sprite-sheet export.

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
- 3D view (orbit) and Make 2D.
- 3D space (Canvas | 3D space in the title bar, or F3): the scene fills the window and you move through it freely. Middle button turns, Shift+middle slides, the wheel zooms toward the pointer, from a whole valley down to one hair. Four looks (Z): lines, plain grey, full colour, and real light, ray traced while you move. A floor grid, a view ball, front/side/top views (Num 1, 3, 7), the camera's frame (Num 0), go to the selection (F), walking (Shift+F, then W A S D). G, R and S move, turn and size, with X, Y or Z for one axis and typed numbers for exact amounts; Shift+D copies, X deletes, H hides, Shift+A adds.
- Tabs along the top of the 3D space (Ctrl+PageUp and PageDown step through them), each with its own tools, panel and look: Layout, Modeling, Sculpting, UV Editing, Texture Paint, Shading and Geometry Nodes. The mode menu at the top left says what the pointer works on: whole objects, the shape (Edit), Sculpt, Texture Paint, Weight Paint or Pose; Tab goes between whole objects and the tab's own mode, Alt+Q takes the mode to the object under the pointer.
  - Edit: 1, 2, 3 pick points, edges or faces; click, drag a box, Alt+click for a ring; G, R, S, E extrude, I inset, Ctrl+B bevel and Ctrl+R loop cut follow the pointer, take typed numbers, and the wheel changes strips and cuts; O makes changes reach further.
  - Brushes (sculpt, paint, weights): F and Shift+F with the pointer set size and strength.
  - UV Editing: the flat picture beside the view, picked in both at once; G, R, S move, turn and size it, L or a double click takes an island, U unwraps, and squares show where it is stretched.
- Import models (3D ▸ Import 3D model, or drop the file on the canvas): glTF/GLB, OBJ with its textures, STL, PLY, FBX, 3MF and USDZ, plus .blend, Alembic and Collada when Blender is installed. Their colours, textures, normal maps and roughness-metal maps come with them, and they are saved inside the .sxp.
- Export as GLB (meshopt and WebP for the web), glTF, STL and 3MF (millimetres, ready to print), OBJ, PLY and USDZ, plus FBX, .blend, Alembic and USD through Blender.
- Asset library (3D panel ▸ Assets): save a selection with a name and place it again with a click, by dragging it onto the canvas, or by name over MCP. It starts with a kit of coins, podium cards, a gift box, link cards, a banner holder and social tiles, each with an empty logo slot that MCP can fill with an SVG or text.
- Blender bridge: when Blender is installed, Render in Blender renders the layer in Cycles with the same camera, lights and studio onto a new layer, and MCP can decimate, remesh, subdivide or smooth objects with Blender's tools.
- Edit mode: pick faces, points or loops (Alt+click) and drag them or move, rotate and scale them with G, R and S (X, Y, Z and typed numbers as in Blender), then extrude (E), inset (I), bevel or round edges (Ctrl+B), loop cut (Ctrl+R), knife, bridge, merge, fill, smooth, subdivide or symmetrize, with proportional falloff and mirror editing. Primitives start as clean quad cages.
- Sculpting: draw, clay strips, inflate, grab, smooth, crease, flatten, pinch, snake hook and mask brushes, mirrored across x, with dynamic topology that adds detail under the brush. Multires keeps sculpted detail when the cage is edited. Voxel remesh, automatic quad retopology and decimate tidy up the result.
- Groups that move, turn, scale and animate as one, nested as deep as you like, in an outliner with fold, hide and lock. Ctrl+G groups, Ctrl+Shift+G ungroups, double-click goes into a group, Ctrl+click picks one part, Shift+click adds to the selection. Ctrl snaps moves and scaling.
- Light objects (point, spot, soft area panels and sun) on top of any preset, or alone with the `None` preset. HDRI lighting from an .hdr or .exr file, with turn, strength and an optional background.
- Camera lens (wide angle to near orthographic), zoom, pan (Shift-drag in 3D view) and roll, with a one-click reset to the flat view. The mouse wheel zooms the 3D camera over 3D objects while the 3D tool is on (Ctrl+wheel still zooms the canvas).
- Named camera objects per 3D layer: add, aim, look through, and cut between them on the timeline (the `camera` key), in every render and export.
- A move and turn gizmo on the selected object or group: x/y/z arrows and rotation rings, one undo step per drag, beside the box handles. The pivot can be moved on its own (Alt-drag the pivot dot, the Pivot sliders, or MCP).
- Area lights cast soft shadows in the quick view as well as in high-quality and path-traced renders.
- sxpaint's own render engine: real light traced on the graphics card (DirectX 12 ray tracing), about 70 times faster than the WebGL tracer in our test scene. With quality set to Path traced, the canvas shows traced pictures while you turn and move things. Cards without ray tracing use the WebGL tracer.

**Motion (animation)**
- A timeline docked under the canvas, like Figma Motion: open it with the **Motion** button in the status bar, Motion ▸ Motion timeline, or Ctrl+Shift+M. Shift+Space plays and pauses.
- Every layer animates. Keyframe Move X/Y, Scale, Scale X/Y, Rotation, Skew X/Y, Opacity, Blur, Hue shift, Brightness, Saturation and Contrast with the diamond buttons in the Motion panel; drag keyframes on the timeline to retime them.
- 3D keyframes: each object's position, depth, tilt, turn, spin, scale and opacity, plus the layer's light direction and intensity and its camera orbit, height and zoom. Moving an object with the 3D handles while it is animated (or with Auto-key on) records a keyframe.
- Motion paths: draw a route on the canvas (Motion panel ▸ Motion path ▸ Draw path) for a layer or a 3D object. It can turn to face the direction of travel, and a closed route loops.
- A camera over the whole picture with pan, zoom and roll keyframes. Each layer has a Parallax setting, so far layers drift slowly and titles can stay put.
- A graph editor for curves (Ctrl+Tab in the timeline), drivers (expressions such as `sin(t * 2) * 20` or `ch('obj:…:x') + 70` that work out a value every frame), and constraints (track to, copy location, turn and scale, child of, limits) on 3D objects, groups and bones.
- Shape keys: sculpt a smile or a blink into a key and mix it in by weight, keyed or driven.
- Rigs: auto-rig a character made of parts (hips, spine, head, arms, legs, IK feet) with automatic weights, or add bones by hand. Pose mode in the 3D tool draws the bones; click one and drag to turn it, Shift-drag to move it. The 3D panel's Rig section has sliders and key diamonds per bone.
- Finger bones found in the hands, weight painting by hand, and clothes that don't stick to the arms beside them.
- Characters (3D panel ▸ Character): sliders for build and face, strand hair, beards and brows in styles, and clothes made to measure. Clips keep working, and every slider goes back exactly.
- Game export: lighter versions with the detail baked into textures, and skeletons, skin weights and animations in GLB, glTF and FBX (Unreal bone names if you want them), plus lighter files for far away.
- Clips and a pose library: turn keyframes into a reusable action, save poses, mirror them left to right, and play clips on strips that repeat, speed up, fade and mix (like Blender's NLA). BVH motion capture is retargeted onto the rig.
- Subsurface scattering for wax, skin, jade, soap and milk: light soaks in, spreads and comes out softer and warmer, in the quick view and as a real random walk in the path tracer.
- Materials from words ("dark brushed steel", "worn blue paint") and from a photo of a surface, made into a seamless tile with relief.
- Node materials worked out per pixel, so they stay sharp however far you zoom in, with outputs for height, clear coat, glow and opacity.
- Raised detail (3D panel ▸ Material): a material's relief moves the surface for real, so bricks, tiles and treads have true outlines and shadows, also in path-traced renders and exports. A painted model can be spread over 4, 9 or 16 textures for sharper close-ups.
- Metals and cloths: 129 metals, alloys and coatings in 16 finishes (brushed, turned, cast, anodised, heat-tinted, aged…), and carbon, aramid and glass weaves whose threads each catch the light their own way. Hard edges get a soft highlight in path-traced pictures without extra triangles.
- Workshop: an AI builds detailed objects from one script (`build_3d`), with bolts, threads, knurls and engraved text; the panel shows its sizes as sliders, with a Shuffle button for another version. `set_studio`, `render_views` and `check_finish` light it, show every side on one sheet and say what is missing.
- Power (3D panel ▸ Render): Gentle, Balanced or Full decides how much of the graphics card, processor and video memory 3D work may take, so the rest of the computer stays usable. The line under it shows the video memory in use.
- Smoke and fire (3D panel ▸ Physics ▸ Smoke or fire, or `smoke` over MCP): an object gives off a smoke plume, steam, fire, a candle flame, a campfire or an explosion, simulated on the GPU in a box around it. Smoke rises with heat, swirls, thins out and flows around other objects; flames light the scene. It plays from the same start as the timeline runs, so every frame scrubs, renders (path traced too) and exports the same.
- Physics (3D panel ▸ Physics): objects fall, collide, bounce and settle (Rapier), with wind, drag, turbulence, swirl and attraction, and the result is baked into ordinary keyframes. One-click presets: coins pour onto a table, drop and bounce, confetti burst, and 3D snow, rain, sparks, embers, confetti, bubbles and petals. Emitters throw copies of any object over time.
- Cards (3D ▸ Stand this layer in 3D): any 2D layer becomes a flat card in the 3D scene, cut out by its transparency, that turns, moves, animates and casts shadows.
- 3D printing (3D ▸ Check for 3D printing): checks the model is a closed solid with walls thick enough and says how much needs supports and how many grams of PLA it takes; STL and 3MF export in millimetres.
- Web components (File ▸ Export web component): the whole document as a looping video with a poster, written as a React component and a plain custom element, with layers left out as HTML slots for real text.
- Geometry nodes (3D ▸ Geometry nodes, or the 3D panel's modifiers): shapes built from a graph of 172 kinds of nodes, which stays editable. Copies onto points, curves into meshes, noise and random values for each point, cutting, bevelling, scattering, booleans, text, loops and simulation. Its inputs are sliders in the 3D panel and take keyframes. 16 ready-made graphs to start from: trees, grass, rocks, fences, chains, ropes, cables, bolts, city blocks, bricks, stairs, beads, machine panels, wire frames, blocks and scattering. A hundred thousand copies stay copies on the canvas, in renders and in GLB files.
- Scatter (a modifier): copies of an object strewn over another object's surface, each standing on it with its own turn and size, from a seed.
- A soundtrack (the note button in the timeline): it plays with the timeline, shows its waveform, beats and bars, goes into MP4 and WebM exports, and its beats are found automatically, so keys and clips can be cut to the music.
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

### The native core

Heavy work runs in `sxcore`, a C++ program the app starts as its own process (`native/`, built by `npm run build:native` with the CMake and MSVC that Visual Studio installs). If it crashes, the app reports it, your document stays as it was, and the next request starts it again. Today it denoises path-traced renders before tone mapping, guided by albedo and normal passes of the same view: 64 samples come out cleaner than 256 with the GPU denoise, so a 1024 px icon renders in about 4 s. It uses [Open Image Denoise](https://www.openimagedenoise.org/) (Apache 2.0, on the GPU through CUDA or HIP when it can, about 80 ms at 1024 px) when a release is unpacked into `native/third_party/oidn`: the build copies its DLLs and licence beside the core (75 MB). Without it the core uses its own edge-aware wavelet filter (about 0.4 s), which is also the better choice for scenes that are mostly glass (`render_3d { denoiser: "built-in" }`). With [Embree](https://www.embree.org/) (Apache 2.0) unpacked into `native/third_party/embree`, the core also ray traces bakes: smooth ambient occlusion that other objects can shade, normal maps baked from a detailed model onto a simple one (high to low poly), and thickness maps; the build copies its DLL, TBB and licence beside the core (37 MB). With the [Jolt Physics](https://github.com/jrouwe/JoltPhysics) source (MIT) in `native/third_party/jolt`, the core simulates cloth and soft bodies: a flag in the wind, a cloth draped over a box, a bouncing balloon (`cloth`), played back from a point cache like keyframes. Without C++ tools the app builds and runs without the core and keeps the GPU denoise.

## Why Electron

sxpaint ships Chromium, so painting performance is the same on every OS. You get the GPU-backed canvas, WebGL for 3D, pointer events with pen pressure, and coalesced input for smooth strokes. The app, the AI bridge and the MCP server all share one TypeScript codebase. Tauri would make a smaller download, but on macOS and Linux it relies on the system WebView, whose canvas and WebGL performance varies.

## Project layout

```
src/main/        Electron main process, file I/O, the local AI bridge (WebSocket, token-protected)
src/preload/     the window.sxpaint API exposed to the renderer
src/mcp/         the MCP server (bundled to out/mcp/server.js)
native/          the native core (C++, CMake): runs as its own process for heavy work such as denoising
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
