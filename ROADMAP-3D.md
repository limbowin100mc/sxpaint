# sxpaint 3D studio roadmap

Plan written 2026-12-20. Section 2 is the state before the plan started; section 7 tracks what is done.

## 1. The goal

Work in sxpaint the way you work in Blender: model, sculpt, texture, light, render, animate, simulate. Then go further where Blender is weak:

- **Speed from idea to finished asset.** An AI can drive every tool through MCP, so a coin, a podium card or a banner takes a few calls instead of an hour of clicking.
- **2D and 3D in one document.** Painting, type, live effects, motion and web export sit next to the 3D scene. In Blender they are separate worlds, or missing.
- **Painting on 3D.** sxpaint's brush engine paints directly on models, in layers. Blender's texture painting is one of its weakest parts.
- **Ease.** Good defaults and a simple mode, so nobody needs 40 hours of tutorials.

Where Blender stays deeper (film-level sculpting, fluids, hair), sxpaint aims for "good enough for design work" and keeps a two-way bridge to Blender for the rest.

### Principles

1. **Every feature lands three ways at once:** a plain-data model, an MCP tool, and the UI. The AI and the user always have the same power.
2. **Non-destructive by default.** Modifiers, materials and effects stay editable; "apply" is a choice, never forced.
3. **Use proven engines.** Renderers, booleans, subdivision and physics come from the open-source libraries Blender itself uses (section 3.8), not home-made versions. Blender's own source is GPL: it is never copied.
4. **Two speeds, one scene.** A fast live preview is always on; the quality engine runs on demand on the same scene.
5. **Everything is undoable,** and every saved file opens in later versions (versioned migrations).
6. **House style in the defaults:** soft rounded forms, studio light, true brand colours, restrained decoration (no glows, rays or sparkles unless asked).

## 2. Where we are today

| Area | Today | Where |
| --- | --- | --- |
| Where 3D lives | A 3D layer inside a 2D document, one three.js scene per layer | `three/scene-layer.ts` |
| Shapes | 10 primitives, plus doodle (extruded outline), lathe and sweep; `round`, `bevel`, bend/twist/taper | `three/build.ts`, `three/geometry.ts` |
| Surface | 13 finishes, gradient, pattern, surface relief, glow, opacity | `three/objects.ts`, `three/types.ts` |
| Structure | A flat list of objects: no groups, parents, pivots or hide switch | `three/types.ts` |
| Camera | Perspective, 28° field of view, fixed at the canvas centre, with yaw/pitch orbit | `three/scene-layer.ts` |
| Lights | Presets with direction, intensity and a shadows switch; no separate lights | `three/lighting.ts` |
| Render | Standard (one pass) or high (averaged passes, contact shading, bloom); no path tracing, no HDRI | `three/hq.ts`, `three/renderer.ts` |
| Materials | Built-in finishes only: no textures, UVs or node materials | `three/objects.ts` |
| Animation | Strong: keyframes, ~25 easings, loops, 36 presets, motion paths, camera, effect keys | `motion/` |
| 2D | Brushes, layers, live effects, generators, fonts, AI photo segmentation (Florence-2) | `engine/`, `fx/`, `photo/`, `main/segment/` |
| 3D files | GLB export only; no 3D import | `three/api.ts` |
| MCP | 41 tools; a session can run an older build than the source | `mcp/server.ts` |
| Stack | three 0.187 (the only 3D dependency), Electron 45, React 19, electron-vite | `package.json` |

## 3. Foundations

Everything later sits on these, so they come first.

### 3.1 Scene model v2

- **Data blocks, as in Blender:** Mesh, Material, Light, Camera, Object (transform + parent + reference to its data) and Collection.
- **Linked duplicates (instances):** many objects share one mesh, so 200 bolts cost one mesh in memory.
- **`ObjectData` gains** `parent`, `pivot`, `visible`, `renderable`, `locked`, `modifiers[]` and a material reference.
- **`SceneData` version 2,** with a migration from version 1. Today's files must open unchanged and render pixel-identical; a test checks this.
- **Where the scene lives:**
  - Keep the 3D layer, which is ideal for design work.
  - Add a **3D workspace** where the scene fills the window and the canvas becomes the camera frame.
  - Several 3D layers can show one scene through different cameras (render layers).

### 3.2 Three compute tiers

| Tier | Runs | Used for |
| --- | --- | --- |
| TypeScript in the renderer | UI thread | Light work, scene edits, small meshes |
| WebAssembly in Web Workers | Background threads | Geometry: booleans, subdivision, UV unwrap, decimation |
| Native core | An Electron `utilityProcess` hosting a C++ N-API addon (`src/native/`) | Path tracing, denoising, physics, volumes |

The native core runs in its own process, so if it crashes the document survives. It ships Windows first, then macOS and Linux, as prebuilt binaries per platform.

### 3.3 WebGPU viewport

- three.js `WebGPURenderer`, with TSL (three.js shading language) node materials and a WebGL fallback.
- **Shading modes:** solid, material preview, rendered, wireframe, x-ray.
- **Overlays:** grid, axes, normals, face orientation, wire on top.

### 3.4 History for 3D

- **Command-based undo with diffs,** instead of whole-scene snapshots. Today's snapshots won't scale to heavy meshes.
- **Mesh data as typed arrays** with structural sharing, so an edit copies only what changed.

### 3.5 Job system

- **Long work becomes a job:** renders, bakes, simulations, exports. A job reports progress and can be cancelled.
- **Bridge calls answer at once with a job id** for anything long, and `get_job` reports progress. This fixes `export_frames` running past the bridge's 120 s answer limit.
- **A render queue:** many sizes, variants and colour tiers rendered in one batch.

### 3.6 Colour management

- A linear workflow with **view transforms** (AgX, Filmic, Standard), exposure and looks; OpenColorIO later.
- **True colour mode:** a brand colour renders as itself. Today gloss shifts colours (gold renders cream, navy turns white), and fixing that takes formulas and scripts outside the app.

### 3.7 Test harness

- **Golden-image tests:** render each feature and compare with a stored image, within a tolerance.
- **Geometry unit tests:** watertight results, normals, counts.
- **File migration tests:** every `.sxp` version opens.
- **MCP contract tests:** every tool's schema and its answers.
- **Performance benchmarks** with the targets in section 5, run on every change.

### 3.8 Libraries to build on

As far as I know, all of these are open source under permissive licences; confirm each licence before bundling.

| Library | Used for | Runs in |
| --- | --- | --- |
| three.js `WebGPURenderer` + TSL | Viewport, node materials | Renderer |
| three-mesh-bvh | Picking, raycasts, sculpt queries | Renderer, workers |
| Manifold (`manifold-3d`) | Booleans (Blender's new solver) | WebAssembly worker |
| OpenSubdiv | Subdivision surface (a TypeScript Catmull–Clark comes first) | Native |
| xatlas | Automatic UV unwrap | WebAssembly worker |
| meshoptimizer, Draco | Decimation, export compression | WebAssembly worker |
| opentype.js, Clipper2 | 3D text, joining and offsetting outlines | Worker |
| three-gpu-pathtracer | Path tracing, version 1 | Renderer (WebGL) |
| Embree, OpenImageDenoise, Cycles (standalone) | Path tracing, version 2 | Native |
| Jolt (or Rapier in WebAssembly first) | Rigid and soft bodies | Native / worker |
| OpenVDB | Smoke, fire, volumes | Native |
| ufbx | FBX import | WebAssembly / native |
| MaterialX, OpenUSD | Material and scene interchange | Native, later |

## 4. Section by section

Each section lists what to build, how it beats Blender, and the MCP side. Items marked **(new)** were not in our earlier discussion: they are things a Blender-class tool needs, or that make it better.

### 4.1 Viewport and navigation (new)

- Orbit, pan, zoom, fly/walk mode, numpad views, frame selected, local view (show only the selection).
- **Gizmos** to move, rotate and scale.
- **Snapping** to the grid, vertices, edges, faces, and in fixed increments.
- **Exact numeric input,** as in Blender: type `G X 20` to move 20 along x.
- A measure tool and units: px, mm, m.
- Quad view and several viewports, plus an optional Blender keymap.
- **Better than Blender:** the camera frame *is* the artboard. You see the finished composition, 2D layers included, while you model.
- **MCP:** `set_3d_view`, `frame_selection`.

### 4.2 Outliner and properties (new)

- A tree of collections and objects with hide, lock and render toggles, search, and drag to set a parent.
- A properties panel for every data block.
- **Better than Blender:** 2D layers and 3D objects live in one tree.
- **MCP:** `get_scene`, a queryable tree (filter by name, type or collection) with lean answers.

### 4.3 Modelling

- **More primitives:** plane, grid, ico sphere, rounded box, star prism, gear, spring, and text.
- **Curves:** Bézier and poly curves with depth, bevel and taper profiles; a curve can be a path or a shape.
- **3D text from any font, and 3D from SVG or images:** built in, with outlines read by opentype.js, unions by Clipper2, and PNG tracing. This removes most of the outside scripting from past projects.
- **A modifier stack:**
  - Boolean, subdivision, bevel, solidify, mirror.
  - Array: linear, radial, along a curve.
  - Screw, lattice, curve deform, simple deform (today's bend/twist/taper), displace, shrinkwrap.
  - Smooth, weld, decimate, voxel remesh, weighted normals.
  - Each modifier can be toggled for the viewport and the render, reordered, and keyframed.
- **Edit mode:**
  - Select vertices, edges or faces.
  - Extrude, inset, bevel, loop cut, knife, bridge, merge, fill.
  - Proportional editing and symmetry.
- **Cleanup:** remesh, decimate, automatic quad retopology.
- **Better than Blender:**
  - Named modifier recipes, such as "coin edge", "rounded tile" and "engraved logo".
  - The AI writes and tunes whole stacks.
  - The full history stays parametric.
- **MCP:** `add_modifier`, `update_modifier`, `remove_modifier`, `edit_mesh` (a list of operations), `add_curve`, and `add_3d_object { text, font }`, `{ svg }` and `{ image }`.

### 4.4 Sculpting

- **Brushes:** draw, clay strips, inflate, grab, smooth, crease, flatten, pinch, snake hook, mask.
- **Dynamic topology, multiresolution and voxel remesh,** with symmetry, face sets, and stencils and alphas (brush stamp images).
- Brushes run on GPU compute (WebGPU).
- **Better than Blender:** sxpaint's pressure and brush engine, with any canvas image usable as a stencil.
- **MCP:** `sculpt_3d` (strokes as point lists, like `draw_brush_stroke`).

### 4.5 UV, baking and 3D painting

- **UVs:** automatic unwrap (xatlas), smart projections, seams, a UV editor, packing, texel density.
- **3D painting:**
  - Paint on the model with sxpaint's brushes into layered textures: layers, blend modes, masks, live effects.
  - Paint several channels at once: colour, roughness, metal, height.
- **Baking:** AO, normals, curvature and lighting, and high-poly to low-poly.
- **Better than Blender:** layered material painting (the Substance Painter kind) built in, where Blender's is basic.
- **MCP:** `unwrap_uv`, `paint_3d`, `bake_3d`.

### 4.6 Materials and shading

- **A physical material:** clearcoat, sheen, transmission, thickness, iridescence, anisotropy, approximate subsurface. three.js has this as `MeshPhysicalMaterial`, the counterpart of Blender's Principled BSDF.
- **A node editor on TSL:**
  - Procedural textures: noise, Voronoi, wave, gradient, brick, checker.
  - Colour ramps, mixing, bump and normal maps.
  - AO and curvature masks for edge wear.
- **Today's 13 finishes become presets** of the node material, so nothing that works now is lost.
- **A material library,** including the house looks: soft plastic, satin metal, clay.
- MaterialX import and export, later.
- **Better than Blender:** a material from a photo or from words, and true-colour solving for brand colours.
- **MCP:** `set_material` (preset, parameters or a node graph as JSON), `save_material`.

### 4.7 Lighting and world

- **Light objects:** point, spot, area (rectangle or disc), sun and emissive meshes, with colour temperature, light linking and a shadow catcher (a floor that only shows shadows).
- **World:**
  - Load HDRI environments (`.hdr`, `.exr`), rotate them, set their strength, or use a sky model.
  - The background can differ from the light source.
- **Today's studio presets become editable light rigs.**
- **Better than Blender:**
  - One-click product rigs.
  - "Light it like this reference."
  - Reflections under control, so gloss stops washing out.
- **MCP:** `add_3d_light`, `update_3d_light`, `set_world`.

### 4.8 Rendering

- **Three engines on one scene:**
  - Live: today's fast render.
  - Quality: today's high render.
  - **Path:** new, with real light bounces.
- **Path version 1:** three-gpu-pathtracer, which runs in WebGL today.
- **Path version 2:** Embree or Cycles in the native core, with OptiX, CUDA or HIP on the GPU, and OpenImageDenoise.
- **Render passes straight into layers:** beauty, alpha, depth, normal, object/material ID, shadow, AO, and per-object masks.
- Render a region of the frame, refine progressively on the canvas, motion blur, depth of field; volumes later.
- **Better than Blender:**
  - Renders land as layers in the document, ready for effects.
  - Colour variants (gold, silver, bronze) render as one batch job.
- **MCP:** `render_3d { engine, samples, passes, region }` (returns a job), `get_job`.

### 4.9 Cameras

- Several cameras, focal length and sensor size, orthographic, lens shift, safe areas.
- Depth of field with a focus object.
- Camera switching on the timeline.
- **Rigs:** dolly, orbit, crane, handheld shake.
- **Better than Blender:** the artboard is the camera, and camera moves come as presets.
- **MCP:** `add_camera`, `set_camera`.

### 4.10 Animation

- **Already strong:** keyframes, easings, loops, presets, motion paths, camera, effect keys.
- **To add:**
  - Graph editor (animation curves) and dope sheet.
  - Actions and clip mixing (Blender's NLA), drivers and expressions.
  - Constraints: track to, follow path, child of, copy transforms, limits.
  - Shape keys, onion skinning, retiming.
  - Audio scrubbing and beat markers.
- **Better than Blender:** presets plus AI choreography, and "animate to the beat of this track".
- **MCP:** `animate_layer` grows to cover objects, groups, lights, cameras and modifiers; `add_constraint`.

### 4.11 Rigging and characters

- Armatures, bones, IK/FK, weight painting, automatic weights, pose library.
- Shape keys for faces.
- **Auto-rig** for humanoids and four-legged animals.
- Motion capture import (BVH, FBX).
- **Better than Blender:** AI posing, and text-to-motion later.
- **MCP:** `add_rig`, `pose_rig`.

### 4.12 Physics and simulation

- Rigid bodies (Rapier in WebAssembly first, then Jolt in the native core), soft bodies, cloth, collisions, force fields.
- Smoke and fire (OpenVDB, GPU grid solver), fluids later, hair and fur (curves plus grooming tools).
- **Bake results** to keyframes or a cache that can be scrubbed.
- **Better than Blender:** one-call presets such as "coins pour onto a table", "confetti burst", "flag waves", "drop and bounce".
- **MCP:** `simulate { preset | settings }` (a job).

### 4.13 Particles, scatter and procedural

- Particle emitters with instanced objects.
- **Scatter** on a surface or inside a volume, with density maps painted on the canvas.
- Instances along a curve.
- A node graph modelled on Blender's geometry nodes, later.
- **Better than Blender:** the 2D generators (snow, confetti, sparks) get 3D twins with the same settings.
- **MCP:** `scatter`, `add_particles`.

### 4.14 Compositing and 2D integration

- The layer stack already does most compositing: live effects, mattes, looks.
- **Render passes feed effects:** depth into fog and depth of field, ID into recolouring, AO into grime.
- An optional node compositor, later.
- **Better than Blender:** compositing isn't a separate editor; it's the layers.

### 4.15 2D inside 3D (new)

- Draw strokes on planes and surfaces in 3D with sxpaint's brushes, like Blender's Grease Pencil.
- 2D layers as cards in 3D space (parallax planes), and projection painting.
- **Better than Blender:** sxpaint is a 2D app first, so the brushes are stronger.

### 4.16 Video editing and audio (new)

- Clip timeline, cuts, transitions, titles, audio tracks with waveforms, beat markers, mp4/webm export.
- Lower priority than the 3D sections.

### 4.17 Import, export and Blender interop

- **Import:** glTF/GLB, OBJ, STL, PLY, FBX (ufbx), USD/USDZ, Alembic (later), SVG, HDR/EXR.
- **Export:**
  - GLB with Draco or meshopt compression and KTX2 textures.
  - USDZ (AR on iPhone), STL and 3MF (printing), OBJ, FBX, Alembic.
  - Image sequences and multilayer EXR.
- **Blender bridge** (optional, when Blender is installed): send the scene as glTF or USD, run a headless Blender render or operation, and bring the result back.
- **MCP:** `import_3d`, `export_3d`.

### 4.18 Asset library (new)

- Save objects, groups, materials, light rigs, animations and whole scenes as assets with thumbnails, tags and search.
- Place assets by dragging, or by name through MCP.
- **Seed it with the house kits:** coins, podium cards, gift boxes, crowns, cards, banner holders, social tiles.
- **Better than Blender:** "place the gold coin, swap in this logo" is one call.
- **MCP:** `save_asset`, `place_asset`, `list_assets`.

### 4.19 Web and real-time export (beyond Blender) (new)

- **Live 3D components:** React Three Fiber or plain three.js, with an optimised GLB.
- **Sprite components:** today's `export_web_sidebar`, generalised to any layer.
- **Next.js components with text slots:** the podium pipeline, built in. Base, front and shadow images, anchors mapped to % positions, and the TSX + CSS written out.
- **MCP:** `export_web_component`.

### 4.20 3D printing (new)

- Real units, manifold check and repair, wall-thickness check, hollowing, STL and 3MF export.

### 4.21 Scripting, MCP and add-ons

- **MCP:**
  - A tool for every feature.
  - `get_scene` queries.
  - **Transactions:** many operations as one call and one undo step.
  - Jobs for long work.
  - Lean answers (`update_3d_object` echoes about 10k tokens of points today).
  - **A version handshake** that warns when the connected server is older than the app.
- **Scripting:** a sandboxed JavaScript/TypeScript API (`run_script`) with the same functions as MCP, plus a macro recorder.
- **Add-ons:** a plugin format with a manifest and permissions.

### 4.22 AI features (beyond Blender) (new)

- **Text to scene through MCP:** already the core idea of the app.
- **Optional image-to-3D and text-to-3D** model generation (local or cloud, opt-in).
- **From photos:** depth to a relief model, segmentation to cut-out cards in 3D (the segmentation engine already exists), a material from a photo.
- **A reference match score:** render, compare with a reference image, and report what differs (colour, light, silhouette).
- Automatic lighting, retopology and UV.
- **A house-style checker** that flags the "AI look": glows, rays, sparkles.
- Local first; cloud features only when switched on.

### 4.23 Files, safety and collaboration (new)

- **`.sxp` version 2:** a zip with JSON plus binary buffers, and textures packed in or linked.
- **Autosave and crash recovery,** plus version snapshots inside a file.
- Shared asset libraries and comments on renders, later.

### 4.24 User experience (new)

- **Workspaces,** like Blender's tabs: Model, Sculpt, Shade, Animate, Render, Paint, Web.
- **Simple mode by default,** with full controls one click away.
- **A command palette:** search any action by name.
- Context hints, an optional Blender keymap, and short built-in tutorials.

## 5. Performance targets

These are targets, not measurements. Reference machine: a mid-range NVIDIA RTX desktop GPU.

| Task | Target |
| --- | --- |
| Viewport, solid shading | 60 fps at 2 million triangles |
| Boolean on a 100k-triangle mesh | under 100 ms (Manifold) |
| Subdivision, level 2, on a 10k-face cage | under 50 ms |
| Path-traced 1024 px icon, denoised | clean in 5 s or less |
| A frame of a 3D animation over the bridge (live engine) | 30 ms or less (today's speed, kept) |
| Building a finished coin through MCP | 6 calls or fewer |
| Opening a 200 MB project | under 3 s, with no UI freeze |

## 6. Phases

Each phase ships something usable and ends with a demo that proves it.

| Phase | What it delivers | Done when |
| --- | --- | --- |
| **0. Foundations** ✅ | MCP version handshake and lean answers; scene model v2 with migration; job system; golden-image test harness; basic colour management | Every existing `.sxp` opens pixel-identical; `export_frames` runs as a job without time-outs; a stale MCP server warns |
| **1. Scene, viewport, camera, lights** ✅ | Groups, parents, pivots, visibility, outliner; gizmos and snapping; cameras; light objects; HDRI | A 40-part podium tilts as one group; the camera moves freely; a scene is lit by an HDRI plus two area lights |
| **2. Modelling I** ✅ | Manifold booleans, subdivision, bevel, mirror, array, solidify; curves; 3D text; SVG and image to 3D | A coin with a milled edge (array) and an engraved logo (boolean) from an SVG, in 6 MCP calls or fewer, all still editable |
| **3. Materials and path tracing I** | Physical materials, textures, TSL node materials, three-gpu-pathtracer, passes as layers, render queue. Native core build setup starts here in parallel | Glass, satin metal and soft plastic render path-traced; gold/silver/bronze variants come out of one batch job |
| **4. Import, export, assets** | glTF, OBJ, STL and FBX import; GLB/USDZ/STL export; asset library; Blender bridge | A model made in Blender opens, is restyled, and goes back; the house kit places by name |
| **5. UV, baking, 3D painting** | Automatic unwrap, UV editor, layered 3D painting, baking | A gift box with hand-painted wear is baked and exported as a textured GLB |
| **6. Edit mode and sculpting** | Mesh editing tools; GPU sculpt brushes, dynamic topology, multiresolution | A soft-toy character sculpted from a sphere, retopologised and painted |
| **7. Native core** | Embree/Cycles path tracing, OpenImageDenoise, Jolt, OpenVDB in a utility process | Path tracing meets the 5 s icon target; a native crash doesn't close the document |
| **8. Animation depth, rigging** | Graph editor, actions, drivers, constraints, shape keys; armatures, auto-rig, motion capture import | A rigged mascot waves using a pose-library clip, cut to the beat of an audio track |
| **9. Physics, particles, procedural** | Rigid bodies, cloth, smoke; particles; scatter; node graph | "Coins pour onto a table" from one preset, baked and rendered |
| **10. Beyond** | 2D in 3D, video editing, web components, AR, 3D printing, add-ons, collaboration | A full promo (3D, 2D, motion, audio) ships as mp4 + a web component from one document |

AI features (4.22) are threaded through every phase: each new feature gets its MCP tool, and the house-style checker grows with it.

## 7. First tickets (Phase 0)

**Status (2026-12-20):** tickets 1 to 5 are done, and ticket 6 is done except the true-colour solve. `npm test` (10 unit tests) and `npm run test:e2e` (11 end-to-end checks) pass. Notes on what was built:

- **Handshake:** the bridge welcome lists `METHODS` (`src/shared/protocol.ts`). The MCP server compares that list with its tools, adds a one-time note to the first tool result when they differ, and answers `get_version`. A unit test keeps `METHODS`, the renderer handlers and the MCP tools in step; it found `set_3d_render` missing from `METHODS`.
- **Lean answers:** `add_3d_object`, `update_3d_object` and `get_canvas_info` return point counts and an unrotated `box`; `geometry` / `geometry_3d: true` returns the points. On a 40-point star the answer is 291 characters instead of 1,059.
- **Scene v2:** `three/migrate.ts` (`migrateScene`, `SCENE_VERSION = 2`) is used when files open. Version 2 adds per-object `visible`: it works in the renderer, picking, bounds, shadow and GLB export, through MCP (`visible`), and as an eye button in the 3D panel. `parent`, `pivot`, `locked`, `modifiers` and material references wait for Phase 1, which is where they get behaviour.
- **Jobs:** `engine/jobs.ts`. `export_animation`, `export_frames` and `export_web_sidebar` run as jobs, with `wait_seconds` and `background`; `get_job` and `cancel_job` answer outside the queue; other drawing calls are refused while a job runs.
- **Colour:** `view` (`neutral` default, `agx`, `standard`) and `exposure` (stops) in both render qualities, through MCP and the 3D panel's Render section. The high-quality shader reuses three.js's tone curves. **Still to do:** the true-colour solve for `gloss` and `polished-metal`. It needs measured renders, and the golden harness can now make them.
- **Harness:** `tests/e2e/` builds into `.test/build`, runs a private copy with its own home folder, drives it over the bridge and the real MCP server, and compares renders with `tests/golden/`. Its first run caught a shader clash that blanked every high-quality render.

1. **MCP version handshake.** The bridge `hello` returns the app version and a hash of the tool list; the MCP server warns when they don't match. Files: `src/main/bridge.ts`, `src/mcp/server.ts`.
2. **Lean answers.** `update_3d_object` and `add_3d_object` return ids and bounds, not every cleaned point (points only on request). File: `src/renderer/src/three/api.ts`.
3. **Scene model v2 types.** Add `parent`, `pivot`, `visible`, `renderable`, `locked`, `modifiers` and a material reference, plus `migrateScene(v1 → v2)`. Files: `src/renderer/src/three/types.ts`, `state.ts`, `scene-layer.ts`.
4. **Job system.** Long bridge methods return `{ job }`; add `get_job` and `cancel_job`; move `export_frames` and `export_animation` onto it. Files: `src/main/bridge.ts`, `src/renderer/src/motion/export.ts`, `src/mcp/server.ts`.
5. **Golden-image harness.** Uses the isolated test copy of the app; it renders scenes from `tests/scenes/*.sxp` and compares them with `tests/golden/*.png`.
6. **Colour management, step 1.** Choice of view transform (AgX / Standard), exposure, and a true-colour solve for `gloss` and `polished-metal`. Files: `src/renderer/src/three/renderer.ts`, `hq.ts`.

Then Phase 1 starts with groups and visibility, the change every later feature depends on.

## 7b. Phase 1 status

**Status (2026-12-20):** built. `npm test` (10 unit tests) and `npm run test:e2e` (16 end-to-end checks) pass. The demo checks are in `tests/e2e/run.mjs`. A 40-part podium is grouped and tilted as one, and ungrouping and undo give the same picture back. A sphere is lit by preset `None`, two area lights, an HDRI and a spot light. The camera moves through zoom, pan, lens, roll and orbit, and `reset` gives the flat view back pixel for pixel. A version 3 file with all of these reopens identical. Notes on what was built:

- **Scene v3** (`three/migrate.ts`): `groups` (`id`, `name`, `parent`, `position`, `pivot`, `rotation`, `scale`, `visible`, `locked`, `collapsed`), `lights`, `lighting.hdri`, per-object `parent` and `locked`, and the camera fields `zoom`, `panX`, `panY`, `lens` and `roll`. Older files open unchanged.
- **Groups** (`three/scene-layer.ts`): world = T(position)·R·S·T(−pivot)·child. Children keep their own coordinates in the group's rest frame, so grouping never moves anything and old objects need no rewrite. The pivot starts at the middle of the contents. Moving something to another group keeps it where it is on screen. Ungrouping bakes the turn and scale into the parts, including everything measured in pixels (outlines, round, bevel). Groups nest, hide, lock, duplicate deep, export to GLB as named groups and take keyframes like objects. The spin pose turns top-level groups as units.
- **Canvas tool** (`three/tool.ts`): a click picks the outermost group, a double click goes one level in, Ctrl+click picks the part itself and Shift+click adds to the selection. Ctrl+G groups and Ctrl+Shift+G ungroups while a 3D node is selected; otherwise Ctrl+G is still the gridlines toggle. Grips work in the parent's frame; Ctrl snaps a move to 10 px and a scale to 10 % steps. Locked nodes can't be gripped. In view mode, Shift-drag or right-drag pans.
- **Outliner** (`three/ThreePanel.tsx`): a tree with fold, lock, eye and delete buttons, Ctrl or Shift multi-select, Group and Ungroup, and group properties (scale, tilt, turn, spin). Lights have their own rows and properties. The Lighting section has add-light buttons and HDRI controls (file, turn, strength, background). The Camera section has lens, zoom, roll and reset.
- **Lights:** point, spot and sun are three.js lights with shadows; area is a `RectAreaLight`. In a high-quality render they shine only in the direct pass, and their position is jittered over `radius`, so shadows soften with size. Power is measured against the default-lens camera distance, so the lens doesn't change it (the first e2e run caught that).
- **HDRI** (`three/renderer.ts`): `.hdr` and `.exr` load through `HDRLoader` and `EXRLoader` into PMREM and are cached by path. The HDRI replaces the preset's environment, and the preset's lights stay. As a background it is drawn under the high-quality accumulation.
- **MCP:** `group_3d_objects`, `ungroup_3d`, `add_3d_light`, `update_3d_light` and `set_3d_view`. `update_3d_object` and `remove_3d_object` also take groups and lights, and `set_3d_lighting` takes `hdri` and an optional `preset`.

**Left for later:**
- Area lights cast no shadows (three.js has no area shadow map); this waits for the path tracer in Phase 3.
- There is one camera per 3D layer, with no camera objects or camera switching.
- The pivot can't be moved on its own on the canvas; MCP `x`, `y`, `z` move the group, not the pivot.
- There is no translate or rotate gizmo with axis handles beyond the existing grips.
- The mouse wheel still zooms the canvas, not the camera.

## 7c. Phase 2 status

**Status (2026-12-20):** built. `npm test` (21 unit tests) and `npm run test:e2e` (20 end-to-end checks) pass. The demo: a coin gets a milled edge (a groove cutter with a radial array, cut away by a boolean) and an SVG star engraved into its top in **5 MCP calls** (add the coin, `add_modifier { recipe: coin-edge }`, `add_3d_object { svg }`, `add_modifier { recipe: engrave }`, `get_canvas_image`). Changing the groove count or turning the engraving off changes the picture, putting them back gives the same picture, and the file saves and reopens identical as scene version 4. Notes on what was built:

- **Scene v4:** objects carry `modifiers` (a stack of steps, each with an `id` and `enabled`) and `curve` (Bézier points kept relative to the object, like a doodle's outline). Version 3 files open unchanged.
- **Evaluation** (`three/modifiers.ts`, `three/mesh-ops.ts`): steps run on the object's real-size geometry, so a result can reach past the original box; bounds and picking use it. Booleans, arrays and mirrors use Manifold (`manifold-3d`, WebAssembly, loaded at start; the page's security policy now allows WebAssembly). Smoothing is my own Loop subdivision, which pulls inward the way Blender's does (Manifold's own smoothing balloons shapes outward). Bevel refines the mesh to the bevel width and smooths twice; a true Minkowski rounding took 9 s on a small part and was dropped. Solidify grows an even inward wall and closes open edges with a rim. Results are cached by a key that includes every object a boolean uses, and a step that fails is skipped and reported in `modifier_issues` instead of breaking the object. Duplicating an object duplicates the hidden helpers its booleans use.
- **Recipes** (`three/modeling.ts`): `coin-edge`, `engrave` and `emboss`. `engrave` picks the face that shows most (how squarely it faces the viewer times its area), fits the artwork to it upright, and straddles the face with it so the cut is exactly `depth`.
- **3D from outlines** (`three/outlines.ts`): SVG through three.js's SVG loader (fill rules and holes kept, strokes reported as left out); text through opentype.js (loaded on first use) into the same path, from a system font, a font file or a Google font fetched as TrueType by the main process (`src/main/fonts.ts`) and cached; pictures traced with marching squares on alpha or brightness, simplified, and nested so holes stay holes.
- **New primitives:** `plane`, `star`, `gear`, `spring`.
- **Curves:** `add_curve` makes a doodle (`as: shape`) or a sweep (`as: path`) from Bézier points; `update_3d_object { curve }` rebuilds it.
- **MCP:** `add_modifier`, `update_modifier`, `remove_modifier`, `add_curve`, and `add_3d_object { text, font }`, `{ svg }` and `{ image }`. `get_canvas_image` waits for Manifold, so a picture never leaves a boolean out.
- **Panel** (`three/ModifierStack.tsx`): the selected object's stack, with turn off, move up and down, remove, the main setting of each step as a slider or menu, and an Add menu (with Coin edge for round objects). The tests only show that it renders without errors; nobody has used it by hand yet.

**Left for later:**
- `edit_mesh` and edit mode belong to Phase 6 (mesh editing tools), so they aren't here.
- More modifiers from 4.3: screw, lattice, curve deform, displace, shrinkwrap, weld, decimate, remesh, weighted normals. There are no separate viewport and render switches, and modifiers can't be keyframed yet.
- The `rounded tile` recipe, and engrave and emboss from the panel (they need an artwork picker; MCP has them).
- Clipper2 isn't used: SVG fill rules and holes come through the SVG loader, and overlapping parts stay separate objects.
- WOFF2 fonts can't be read (opentype.js has no Brotli), so Google fonts come as TrueType.
- Flipping the canvas mirrors objects but not the vectors inside their modifiers.

## 8. Risks

| Risk | Mitigation |
| --- | --- |
| Scope: Blender is enormous | Phases each ship value; the "done when" demos keep focus on real work |
| Native builds per operating system, GPU differences, Electron upgrades breaking addons | N-API (stable across Electron versions), prebuilt binaries, WebGL/WebAssembly fallbacks for every native feature |
| Licences | Never copy Blender code (GPL); check each library's licence before bundling |
| JavaScript performance | Profile first; move hot paths to WebAssembly workers or the native core |
| File format churn | Versioned scene data, migrations, and migration tests in the harness |
| UI complexity | Simple mode by default, workspaces, command palette |

## 9. Open questions

1. **Platforms:** Windows only at first, or macOS and Linux from the start?
2. **GPU:** which GPUs must path tracing support? OptiX only runs on NVIDIA; CUDA and HIP cover more.
3. **AI 3D generation:** local only, or are cloud models allowed (opt-in)?
4. **Order after Phase 0:** Phases 1 and 2 are the recommended next steps. Should rendering (Phase 3) move earlier?
