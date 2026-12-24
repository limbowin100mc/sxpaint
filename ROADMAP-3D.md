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
| 3D files | GLB export only; no 3D import (Phase 4: import and export in 11 formats, Blender bridge) | `three/import3d.ts`, `three/export3d.ts`, `three/blender.ts` |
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

The native core runs in its own process, so if it crashes the document survives. It ships for Windows only (decided 2026-12-21).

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
- **Better than Blender:** a material from a photo or from words (built, 7n), and true-colour solving for brand colours.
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
| **3. Materials and path tracing I** ✅ | Physical materials, textures, TSL node materials, three-gpu-pathtracer, passes as layers, render queue. Native core build setup starts here in parallel | Glass, satin metal and soft plastic render path-traced; gold/silver/bronze variants come out of one batch job |
| **4. Import, export, assets** ✅ | glTF, OBJ, STL and FBX import; GLB/USDZ/STL export; asset library; Blender bridge | A model made in Blender opens, is restyled, and goes back; the house kit places by name |
| **5. UV, baking, 3D painting** ✅ | Automatic unwrap, UV editor, layered 3D painting, baking | A gift box with hand-painted wear is baked and exported as a textured GLB |
| **6. Edit mode and sculpting** ✅ | Mesh editing tools; GPU sculpt brushes, dynamic topology, multiresolution | A soft-toy character sculpted from a sphere, retopologised and painted |
| **7. Native core** ✅ (part) | Embree/Cycles path tracing, OpenImageDenoise, Jolt, OpenVDB in a utility process | Path tracing meets the 5 s icon target; a native crash doesn't close the document |
| **8. Animation depth, rigging** ✅ | Graph editor, actions, drivers, constraints, shape keys; armatures, auto-rig, motion capture import | A rigged mascot waves using a pose-library clip, cut to the beat of an audio track |
| **9. Physics, particles, procedural** ✅ | Rigid bodies, cloth, smoke; particles; scatter; node graph | "Coins pour onto a table" from one preset, baked and rendered |
| **10. Beyond** ✅ | 2D in 3D, video editing, web components, AR, 3D printing, add-ons, collaboration | A full promo (3D, 2D, motion, audio) ships as mp4 + a web component from one document |
| **11. Game-ready characters** ✅ (part) | Skeletons and animations out and in, game versions with baked detail and LODs, finger bones, weight painting, materials that survive Unreal, hair, clothes, face and build in the app | The man walks in the user's Unreal level on his own skeleton, without hand fixes |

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

**Status (2026-12-21): the five items left for later are built.** `npm test` (137 unit tests, 12 of them new in `tests/unit/transform-math.test.ts`) passes, and so do five new end-to-end checks plus the cube, podium, modifiers, coin, lights, camera, saving, modes, pose and graph-editor checks. Every golden matches at 0.00 %. The maths is in a new pure module, `three/transform-math.ts`.

- **Camera objects** (`scene-layer.ts`, `api.ts`, `ThreePanel.tsx`): a 3D layer keeps its own `view` as the default camera, so old files open unchanged and need no new scene version. It can also hold named cameras (`cameras`, each a view plus `id`, `name` and a shot `number`) and an `activeCamera`. Orbit, pan, zoom and lens edits go to whichever camera is being looked through. Changing a camera object is an undo step; changing the layer view is not, as before. Cameras show as rows in the outliner (click to look through one) and in the Camera section ("View through", Add camera, Delete camera). They save, reopen, duplicate with the layer, undo, and render in `render_3d`, `get_canvas_image` and every export.
  - **Timeline:** the new scene channel `camera` holds shot numbers (0 is the layer's own view). It is step-sampled, so it cuts and never blends, like Blender's camera markers.
  - **Measured:** keys 0 → 2 → 1 at 0, 1 and 2 s render the layer view, the top camera (also at 1.99 s) and the side camera, each 0.00 % off its still. The exported frames cut too.
  - **MCP:** `add_3d_camera` and `update_3d_camera` (aim with `position` and `target` in canvas pixels, or set yaw/pitch/zoom/pan/lens/roll). `set_3d_view` gains `camera` (switch; `"none"` for the layer view), `pan_z`, `position` and `target`. `remove_3d_object` deletes cameras, and `animate_layer` takes `property: "camera"`.
  - **Behaviour change:** keyed `camera_yaw` and `camera_pitch` now keep the view's pan, lens, roll and zoom; before, they reset them.
- **Movable pivot:**
  - **Objects:** an object's `pivot` is an offset from its middle in its unturned frame. Its `x`, `y`, `z` stay the unturned middle, so moving a pivot never moves the object; for a turned object the stored middle is re-solved so the picture stays put. Physics, keyframes and resizing respect it.
  - **Groups:** a group's `x`, `y`, `z` are its pivot, as before. Moving the pivot re-solves the group's position.
  - **Where it moves:** in the panel (Pivot X/Y/depth sliders and "Centre pivot" for objects and groups), on the canvas (Alt-drag the gizmo's pivot dot; Alt with an arrow moves the pivot along that axis), and over MCP (`update_3d_object { pivot: {x, y, z} }` as an absolute canvas point; `null` puts it back in the middle).
  - **Measured:** setting a pivot changes 0.000 % of the picture. A quarter turn about a corner swings a 140 px cube 145 px. Half a turn of a group about one part puts the other part exactly where expected.
- **Gizmo** (`tool.ts`): in Select mode the selected object or group shows thin x/y/z arrows with small cones (red, green, blue, muted), three rotation rings, and a pivot dot. Rings seen edge-on fade. The hovered or dragged part turns white, and a pill shows the amount ("X +24", "Spin 30°").
  - **Arrows** move along the scene axis, in the parent's frame; Ctrl snaps to 10 px.
  - **Rings** turn about that world axis through the pivot. A ring facing the viewer follows the pointer round; an edge-on ring follows the drag along its tangent. Shift snaps to 15°.
  - **Box grips:** the corner, side and depth grips keep priority, and a drag elsewhere inside the box still moves freely.
  - **Undo:** each drag is one undo step.
  - **Measured (real CDP mouse drags):** 60 px along the x arrow moves only x. The y arrow moves only y. A 30° clockwise drag round the facing ring gives rotation z = 30° with x and y untouched. An Alt-drag moves only the pivot (0 % picture change), and four undos take the four drags back one at a time.
- **Wheel zoom** (`engine/editor.ts` Tool `wheel` hook, `tool.ts`): with the 3D tool active, the wheel over a 3D layer's objects (or the box around them) zooms the 3D camera toward the point under the pointer. Ctrl+wheel still zooms the canvas; off the content, or with any other tool, the wheel scrolls the canvas as before. Through a camera object, a burst of notches is one undo step.
  - **Measured:** one notch gives zoom 1 → 1.11, and the opposite notch returns to 1. Ctrl+wheel leaves the 3D zoom alone.
- **Area light shadows in the quick view** (`renderer.ts`, `scene-layer.ts` `syncAreaShadows`, `hq.ts`):
  - **How:** each visible area light gets a shadow stand-in, a spot light of zero strength at its panel, aimed at the objects. The shader patch dims the panel's `RectAreaLight` by that spot's shadow; the stand-ins are added last, so they are the last spot shadows.
  - **Softness:** the soft edge is sized from the panel (panel size × objects' extent ÷ distance). The shadow map coarsens so the PCF blur spans it.
  - **High quality:** the stand-in moves over the panel each pass, for a true penumbra.
  - **Path tracer and Blender:** they never see the stand-ins and light with the panels as before. `shadows` now works on area lights, in the panel and over MCP.
  - **Measured:** a wall under a 160 px panel drops from 249.8 to 101.1 brightness inside the shadow. The half-lit edge is 7 px wide for a 160 px panel and 16 px for 420 px. A high-quality render gives 253.7 → 199.9, and a path-traced render still runs.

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

## 7d. Phase 3 status

**Status (2026-12-20):** built, except the node editor and the native core (below). `npm test` (27 unit tests) and `npm run test:e2e` (24 end-to-end checks) pass, and the path-traced goldens come out identical from one launch to the next. The demo: a soft-plastic cube, a clear-glass ball and a satin-metal cylinder render path-traced. One `render_3d` job then renders gold, silver and bronze variants of a scene, with beauty, alpha and an object mask for each: 9 pictures, added as layers in one undo step, in about 5 s. Notes on what was built:

- **Scene v5:** objects carry `material` (physical settings over their finish, plus procedural `textures`), and render settings take `quality: 'path'`, `bounces` and `denoise`. Version 4 files open unchanged. Every raster material is now a `MeshPhysicalMaterial` built from `resolveMaterial`, and every older golden still matches exactly.
- **Materials** (`three/materials.ts`, `three/procedural.ts`): roughness, metal, clear coat, sheen, transmission with IOR, thickness and attenuation, iridescence, anisotropy and specular. Textures are periodic, seeded noise, voronoi, wave, brick, checker and scratch patterns, baked to tiling maps for colour, roughness, metal or relief (relief becomes a normal map for the path tracer). There are 18 library materials, and the user can save more (`save_material`, stored in the app's settings).
- **Path tracer** (`three/pathtrace.ts`, three-gpu-pathtracer 0.0.28 on three-mesh-bvh): three tracers share the GPU. The main one traces the objects. A half-size one traces the floor with the objects as matte ghosts, and an eighth-size one traces the bare floor; their ratio gives the soft shadow on the canvas, so the canvas stays transparent. An edge-aware denoise runs when the last sample is in. The layer refines in the background after each edit; `get_canvas_image`, exports and saves wait for the finished picture. Light objects become real area, spot, point and sun lights, so area lights finally cast shadows. Path renders are matched in exposure to the raster ones.
- **Repeatable pictures:** the same scene traces to the same pixels every time. Getting there meant working around four problems in the tracer library:
  - Its "stable noise" mode resets its sample tables unshuffled, which biased the lighting, so I don't use it.
  - It sorts lights by random uuid, so lights are now named in order.
  - It sizes itself from whatever size the shared canvas has at that moment, so it is now sized per render.
  - It draws on `Math.random` outside its seeds, so tracing now runs on a seeded stream that restarts for each scene.
- **Jobs and passes** (`three/render-job.ts`): `render_3d` runs on the job system (one job at a time, so jobs form the render queue). It covers passes, variants, regions, files and layers. Shadow and AO passes are traced; depth, normal, id, material, alpha and masks are raster passes.
- **Panel:** a Quality menu (Standard, High, Path traced) with samples, bounces, shadow softness, denoise and live progress. The selected object gets a Material section: apply a library material, sliders for the physical settings, a texture stack (pattern, what it changes, scale and strength) and Save to library. The tests only cover the panel through the same calls it makes; nobody has used it by hand yet.
- **MCP:** `set_material`, `save_material` and `render_3d`; `set_3d_render` takes `quality: path`, `samples` up to 4096, `bounces` and `denoise`. There are 56 tools.

**Left for later:**
- **Speed:** 1024 × 1024 at 256 samples takes 5.5 to 6.6 s on an RTX 5060 (it varies from run to run) against the 5 s target. The native core (Phase 7) is where that target is really meant to be met.
- **Node materials:** there is no TSL node editor. Textures are a stack, not a graph. *(Built later as a baked node graph: see 7k.)*
- **Not built yet:** subsurface scattering, edge wear, and baked ambient occlusion in materials. *(Subsurface built 2026-12-21: see 7m. Edge wear and baked occlusion came with 3D paint and nodes.)*
- **Grain and fallback:** at 256 samples soft plastic keeps a fine grain in shadow; the denoise is a simple edge-aware blur, not OpenImageDenoise. A computer without float render targets falls back to the high-quality raster render.
- **Scaling:** *(done 2026-12-21)* glass now follows scale. A material remembers the size it was set at (`sizeRef`, filled in by the app), and `resolveMaterial` scales `thickness` and `attenuationDistance` by the object's glass size now over that size. The glass size is the cube root of w × h × d times the scale of every group it is in, and the path tracer reads it off the mesh, so a keyframed or posed scale counts too. Stored values are never rewritten by a resize; new values typed in the panel or sent over MCP are taken at the current size. Older files fill in `sizeRef` on load and look the same, and every golden still matches exactly. The e2e check "glass follows scale" measures 160 px → 320 px for twice the size, back to 160 px in a group scaled by half and 480 px posed at 1.5 ×; path traced, a tinted ball let through 0.642 of its red and green against blue small and 0.658 at twice the size, against 0.555 for the old behaviour.
- **Native core setup:** not started. The Visual Studio 2026 Build Tools and Rust are installed, but CMake is not on the PATH.

## 7e. Phase 4 status

**Status (2026-12-20):** built, except KTX2 textures, image sequences and multilayer EXR (below). `npm test` (31 unit tests) and `npm run test:e2e` (28 end-to-end checks) pass. The demo, in one check:

1. Blender 5.3 makes Suzanne and saves her as a .blend.
2. sxpaint opens the .blend (through Blender, in about 2 to 4 s) and makes her gold.
3. Blender decimates her from 3,936 to 1,574 triangles, and she comes back in her place, still gold.
4. She goes back out as a .blend and as an FBX, and Blender reads both.
5. Cycles renders her with sxpaint's camera, lights and studio surroundings onto a new layer, in about 5 s at 24 samples.

The kit places by name: `place_asset { asset: "coin", material: "gold", logo: "<svg…>" }` gives a gold coin with the logo in its slot, in one undo step.

Notes on what was built:

- **Scene v6:** a new shape, `mesh`, holds imported geometry. It is stored fitted to a unit box, so `size`, tilt, deforms, materials and animation work on it as on any other shape. The meshes (positions, normals, UVs, vertex colours, indices and a colour texture) are saved inside the `.sxp` and shared between objects that use the same one. Version 5 files open unchanged.
- **Import** (`three/import3d.ts`): GLB/glTF (Draco and meshopt too), OBJ with its .mtl and textures, STL, PLY, FBX, 3MF and USD/USDZ. Each model material becomes a finish, a colour and physical settings; its colour, normal and roughness-metal pictures come along (roughness and metal packed into one picture the glTF way), so a textured GLB comes back looking the same (0.66% of pixels changed in the check). Mirrored parts are fixed, instances are expanded, and a model with more than 96 parts has its look-alike parts merged. Through Blender it also opens .blend, Alembic, Collada and X3D. You can drop a file on the canvas or open it with File ▸ Open; either way it goes into the current picture.
- **Export** (`three/export3d.ts`): GLB and glTF (meshopt and WebP through glTF-Transform), STL and 3MF (in millimetres and standing on the bed), OBJ and MTL, PLY with vertex colours, and USDZ. FBX, .blend, Alembic, USD and Draco GLB go through Blender. glTF-Transform's `functions` package is left out because it compiles code from strings, which the app's content security policy forbids, so compression uses its extensions directly.
- **Blender bridge** (`main/models.ts`, `three/blender.ts`): it finds the newest Blender in Program Files, or the one at `SXPAINT_BLENDER`. Each job runs Blender headless with a script for one of three jobs:
  - converting a file;
  - running modifier steps (decimate, remesh, subdivide, smooth, triangulate, weld, shade smooth or flat);
  - rendering.

  The render rebuilds sxpaint's camera (vertical field of view, zoom), lights (energy converted per kind) and a shadow catcher. The studio panorama is written out as a Radiance .hdr world and turned to match, so reflections look the same as in sxpaint. The shadow catcher gives the full shadow, so a quick Workbench render of the objects alone tells it apart, and it is scaled to the strength sxpaint gives it, as the path tracer does.
- **Asset library** (`three/assets.ts`): assets are saved in the app's settings folder as JSON, with a 160 px thumbnail. The built-in kit has six pieces (Coin, Podium card, Gift box, Link card, Banner holder and Social tile), each with an empty logo slot; crowns are left out. Placing an asset gives it fresh ids and wraps it in one group. `material` and `color` restyle its body, and `logo` (SVG, file or traced picture) or `text` fills the slot.
- **Panel and menu:** the 3D panel has an Assets section (search, a thumbnail grid, click or drag onto the canvas to place, save the selection under a name, delete your own) and Import and Export buttons; Render in Blender shows when Blender is installed. The 3D menu has Import 3D model, Export 3D model (every format) and Render in Blender. The checks cover these through the same calls the panel makes, but nobody has used the panel by hand yet.
- **MCP:** `import_3d`, `export_3d`, `save_asset`, `place_asset`, `list_assets` (with `preview` for a thumbnail), `blender_render` and `blender_process`. There are 63 tools.

**Left for later:**
- **Not built yet:** KTX2 textures, multilayer EXR export, and Draco without Blender. (Image sequences already come from `export_frames`.)
- **Import gaps:** emissive pictures in imported files are dropped; animations and skins come in since Phase 11 (occlusion pictures come in since Phase 5).
- **Assets:** material-only, animation and whole-scene assets aren't there yet (objects, groups and light rigs are). Dragging an asset onto the canvas is wired up but only tested through the call it makes.
- **Blender look:** the materials come across as glTF, so the finer physical settings (sheen, iridescence, anisotropy) are approximate. The Blender render takes about 2.5 s longer for its shadow pass.

**Fixed along the way:** the high-quality raster render used to leave faint ghost copies of every part across a white canvas. The canvas's contact shading read the whole sky dome, and low sky directions throw long, sharp shadows across a canvas that sits behind the parts. It now reads a narrow cone of its own light, sampled densely enough that its shadows blend into one soft contact shadow. Every raster golden was rewritten after a side-by-side check.

## 7f. Phase 5 status

**Status (2026-12-21):** built, except a UV editor you can drag islands in, hand-marked seams and texel-density tools (below). `npm test` (34 unit tests) and `npm run test:e2e` (30 end-to-end checks) pass. The demo is one check:

1. It makes a red gift box (body and lid).
2. It unwraps the box: six islands filling 75% of the texture.
3. It wears the edges from the shape (pale paper showing through, rougher and sunk in), then crayons two scuffs on by hand. The strokes land in about 0.7 s.
4. It saves and opens the paint again, then bakes it with ambient occlusion. The look stays the same.
5. It exports a GLB with colour, roughness-metal, normal and occlusion textures on every part, and imports it again with all of them.

Notes on what was built:

- **Scene v7:** objects carry `paint` (a texture size and layers), and the scene carries `pictures`: painted strokes stored as PNGs by content hash, so undo snapshots stay small. Version 6 files open unchanged.
- **Unwrapping** (`three/uv-unwrap.ts`, `three/uv-tools.ts`): xatlas compiled to WebAssembly (`xatlas-wasm`, MIT). It unwraps at the object's true proportions, so texels are the same size on every face. Unwrapping turns the object into a model. On the GPU, the colour picture, gradient, pattern, roughness texture and existing paint are redrawn onto the new layout, and the gutters are filled out to the whole atlas so seams don't bleed. A model whose own UVs already don't overlap is kept as it is.
- **Maps from the shape** (`three/bake.ts`): position and normal are drawn in UV space on the GPU. Curvature is measured per texel from neighbours within 5% of the object's size, on a grid of at most 256 points, then scaled to each object's own edges, so a softly rounded box still shows its wear. Ambient occlusion comes from 96 depth views around the object, gathered in UV space. These take about 0.3 to 0.7 s per object and are cached.
- **Layers** (`three/paint.ts`): each layer has a mask (strokes, everywhere, edges, cavities or occlusion) with amount, sharpness and noise. The noise shifts the threshold, so worn edges chip rather than fade. Layers put down colour (five blend modes), roughness, metal and height, and height becomes a normal map. The result is three pictures (colour, roughness-metal and normal), redrawn when a layer changes.
- **Brush strokes** (`three/paint-brush.ts`): a stroke is drawn flat with the 2D brush engine, then projected through the camera onto the model's texels. A depth pass keeps it off surfaces that are hidden, and it fades on faces turned away from the camera.
- **Bake** (`bakeObject`): writes the layers (and optionally occlusion) into the model's own pictures, so `export_3d`, the path tracer and Blender see an ordinary textured model. It can also save the maps as PNG files.
- **App:** the 3D tool has a Paint mode with the Brush tool's brush, size and opacity, an Erase toggle, and right-click to erase. The 3D panel has a Paint section: preset layers (Paint, Fill, Edge wear, Dirt), the layer list, mask and channel settings, texture size, a UV layout view, Unwrap UVs and Bake into model. As in Phase 4, the checks go through the calls the panel makes, but nobody has used it by hand yet.
- **Import:** GLB occlusion maps now come in too, packed into the red channel of the roughness-metal picture.
- **MCP:** `unwrap_uv`, `paint_3d` and `bake_3d`. There are 66 tools.

**Left for later:**
- **UV editor:** the panel shows the layout, but you can't move islands, mark seams or match texel density across objects yet.
- **Painting:** strokes land when the pointer lifts, not while you drag. There are no layer masks painted separately from the layer, no stencils or projected pictures, and no symmetry.
- **Baking:** ~~no high-to-low-poly normal baking and no thickness map~~ (built on Embree, see 7g2). The bake from a detailed object takes normals only, not its colour or occlusion.
- **Big models:** unwrapping refuses models over 400k triangles. Above about 100k it takes several seconds.

## 7g. Phase 6 status

**Status (2026-12-21):** built, except face sets, sculpt stencils, a free-hand knife, and sculpting on the GPU (below). `npm test` (59 unit tests) and `npm run test:e2e` (33 end-to-end checks) pass. The demo is one check:

1. It starts from a sphere.
2. It pulls two ears out with snake hook and dynamic topology, mirrored, then inflates and smooths them round.
3. It inflates a muzzle, presses eye sockets in and creases a smile. Six strokes take about 0.25 s.
4. It retopologises the sculpt into about 3000 even quads that look the same.
5. It paints a cream muzzle, eyes and a nose on, then saves and reopens the file. The faces and the paint come back.

A second check extrudes, insets and loop-cuts a cube, undoes each step, then gives it two multires levels. It sculpts the fine level, edits the cage, and the sculpted detail follows.

Notes on what was built:

- **Scene v8:** models keep their polygon faces (`poly` on the mesh asset: positions, corner counts, vertex ids, corner UVs, a mask, a smooth angle) and save them with the file. Objects can carry `multires` (a cage mesh and a level count). Version 7 files open unchanged.
- **Polygons** (`three/poly.ts`): welded faces with drawn arrays split where shading or UVs differ. It has Catmull-Clark (coarser levels are a prefix of finer ones, which multires uses), triangles paired back into quads, and quad cages for the primitives (a quad sphere without poles). Unwrapping now carries the UVs onto the faces; a quad whose diagonal is a seam becomes two triangles.
- **Edits** (`three/edit-ops.ts`): about 20 operations on a selection, with proportional falloff and symmetry. Each is tested for closed, consistently facing results (volumes are checked).
- **Sculpting** (`three/sculpt.ts`): brushes in the object's true space, using a BVH (three-mesh-bvh) for rays, a vertex grid for neighbours, and falloff × strength × pressure × (1 − mask). Dynamic topology splits long edges and collapses short ones under the brush, with a link check and a flip check, so the surface stays closed. While you drag, the app shows the sculpt live through a geometry override on the scene layer, and the stroke becomes one undo step when you let go.
- **Remesh and retopology** (`three/remesh.ts`): a sign grid from ray parity, surface-nets quads, then snapping onto the original surface and relaxing along it. Retopology picks the voxel for a face count. Decimate uses meshoptimizer.
- **App:** the 3D tool has Edit and Sculpt modes (see MCP.md), with a wireframe and selection overlay, a brush circle, Blender's keys where they fit, and a Mesh section in the 3D panel. One check drives them with a real mouse and keyboard through the DevTools protocol (the private test copy turns it on): a sculpt stroke, right-drag to dig, Shift to smooth, undo per stroke, clicking and dragging a face, Alt+click loops, A, E, Ctrl+R, Ctrl+B, G Z 30 Enter, S X 2 Enter, R with the pointer, Esc, the panel's Extrude, and the brush keys. Handles for moving the object are hidden in Paint, Edit and Sculpt, where they used to catch the first press.
- **Bevel:** picked edges become strips; one segment is a chamfer, more are rounded with a curve bending toward the old edge. Where three or more bevelled edges meet, the corner is rings on the ball that best fits the rim, never bulging past the old corner. A bevel too wide for the shortest edges narrows evenly everywhere, so short edges don't pinch.
- **Speed:** a stroke keeps its ray tree and refits it every few moves, and dynamic topology refines once each time the brush moves a third of its radius. On a 100k-point model a move takes about 12 ms with dynamic topology and 10 ms without; in the app, a mouse move takes about 7 ms.
- **MCP:** `edit_mesh` and `sculpt_3d`. There are 68 tools.
- **Fixed along the way:** a picture asked for right after a change could show the frame before it (a pending frame wasn't flushed), and the sculpt grid's cell keys overflowed 32 bits.

**Left for later:**
- **Sculpting:** it runs on the CPU, which is fine to about 200k points. There are no face sets, stencils, alphas, cavity masking or layer stacks, and only one symmetry axis at a time.
- **Edit mode:** there's no free-hand knife, crease weights, edge-only selection (edges are picked by their ends), vertex bevel, or a bevel that narrows only where it must. G, R and S keep to the object's own axes, not the world's or the view's (Blender's double X).
- **Retopology:** it follows the surface evenly, not edge flow; there are no guide curves, and thin parts under two voxels thick are lost.

## 7h. Phase 8 status

**Status (2026-12-21):** built, except weight painting by hand, a four-legged auto-rig, FBX motion capture, onion skinning and audio scrubbing (below). Phase 7 (the native core) is skipped for now: it needs C++ toolchains and prebuilt native libraries that aren't set up on this machine. `npm test` (90 unit tests) and `npm run test:e2e` (42 end-to-end checks) pass. The demo is one check: a mascot of four parts is auto-rigged; two poses go into the pose library; the poses are keyed on beats 0, 1 and 2 of a 120 BPM drum loop and captured as a two-beat "Wave" clip; one strip plays it from beat 2, fitted to two beats a pass, four times. Frames on beats 2, 3, 4 and 7 show arm in, hand out, in and out; nothing moves before beat 2; the MP4 export carries the sound. Notes on what was built:

- **Graph editor** (`motion/GraphView.tsx`): every channel's curve, with keys that drag in time and value and Bézier handles that reshape the easing. Ctrl+Tab switches the timeline between the dope rows and the graph.
- **Drivers** (`motion/expr.ts`): a small, safe expression language (numbers, operators, `sin`, `noise`, `wiggle`, `clamp`, `lerp`, `smoothstep`, `ch()` for other channels, `t`, `frame`, `value`, `beat`, `bar`, `beat_phase`), compiled once, worked out every frame after keyframes. Errors name the bad part.
- **Constraints** (`three/constraints.ts`): track to, copy location, turn and scale, child of, and limits, with influence, applied in order after drivers every frame, on objects, groups and bones.
- **Shape keys** (`three/shapekeys.ts`): keys store whole shapes mapped through the model's polygon points, so drawn and sculpted points stay matched; sculpting into a key adds to it. Weights are channels like any other.
- **Rigs** (`three/rig.ts`, `rig-api.ts`, `rig-templates.ts`): bones live on groups, with a rest frame (Y along the bone, then roll) and a pose (Euler degrees in the bone's axes; shifts in canvas pixels, so dragging an IK control does what it looks like). IK is CCD with a pole and influence, solved after FK. Skinning is linear blend on the CPU, four weights a point; automatic weights come from distance to the bones, with candidates limited to bones inside each part. The biped template has mascot proportions, mirrored markers and IK feet. Scene version 9 (weights live in a new `data` store saved with the scene).
- **Actions, poses and strips** (`motion/clips.ts`): actions name bones by name, so one clip plays on every rig with those names. Strips repeat, scale speed, fade in and out, mix by influence and add or replace, before the layer's own keys. Strips can start on a beat and fit a pass to a number of beats.
- **Motion capture** (`motion/bvh.ts`): BVH is read and retargeted by bone direction: each bone turns to point where its mocap joint points, so a T-pose capture fits an A-pose mascot. Common Mixamo and CMU names map by themselves; spine and chest come from the joints between hips and neck; root motion is scaled by leg length; keys a straight line can stand in for are dropped. IK on the moved chains is turned off (keep_ik keeps it).
- **Soundtrack** (`motion/audio.ts`, `beats.ts`): sounds are saved inside the `.sxp` by content hash. Beats come from loudness rises in two bands, the tempo from their autocorrelation leaning toward 120 BPM, then each beat is tracked from the last onto the hit next to it, and the tempo is fitted through the beats found. It plays in step with the timeline (loops and jumps restart it) and goes into MP4 (AAC) and WebM (Opus) exports through a WebAudio track.
- **App:** Pose mode in the 3D tool (bones drawn over the view, click to pick, drag to turn about the joint, Shift-drag to move, auto-key on drop), a Rig section in the 3D panel, and timeline rows for the soundtrack (waveform, beats, bars) and clip strips (drag, snapping to beats). One check drives Pose mode with a real mouse.
- **MCP:** `constrain_3d`, `shape_keys_3d`, `rig_3d`, `clips_3d` and `soundtrack`, `drivers` and `beat` times in `animate_layer`. There are 73 tools.
- **Fixed along the way:** opening a saved scene dropped its imported meshes, sculpts and paint, because the migration rebuilt the scene without them; frame times in the beat finder were 0.2% off, which added up over a song.

**Left for later:**
- **Rigging:** no weight painting by hand (weights are automatic or rigid), no four-legged template, no bendy bones, and skinning runs on the CPU (fine to about 100k points).
- **Animation:** no onion skinning, retiming tools or dope-sheet box select; strips can't be trimmed in the timeline (only moved), and actions aren't edited in place.
- **Mocap:** BVH only, no FBX; retargeting doesn't fix foot sliding.
- **Sound:** one soundtrack, no scrubbing sound while dragging the playhead, no stems.

## 7i. Phase 9 status

**Status (2026-12-21):** rigid bodies, force fields, emitters, 3D particles and scatter are built; cloth, soft bodies, smoke and fire, density-map scatter and the node graph are not (below). `npm test` (95 unit tests) and `npm run test:e2e` (45 end-to-end checks) pass. The goal is one check: `simulate { preset: "coins-pour", count: 20 }` on an empty canvas makes a coin and a table, pours twenty coins in about a second of work, bakes them to keyframes, and the last frame path-traces: 18 of 20 end on the table, none sinks into it. Notes on what was built:

- **Rigid bodies** (`three/physics-sim.ts`, pure and unit-tested): Rapier 0.21 in WebAssembly (`@dimforge/rapier3d-compat`, Apache-2.0), at 100 px a metre and 981 px/s² of gravity. Balls, boxes, cylinders, convex hulls and triangle meshes; a group is one compound body. Active, passive and animated (kinematic, following its own keyframes) bodies; friction, bounce, density or mass, damping, starting speed and spin; continuous collision for fast things; substeps. A body counts as settled after half a second still. It runs in steps that let the app breathe, can be cancelled, and gives the same result every time.
- **Force fields:** wind (air speed), drag, turbulence (gusts from smooth noise), vortex and attract, each with strength, place, radius and how strongly bodies feel them.
- **Bake** (`three/physics.ts`): every frame's pose becomes keys for position and turn, kept continuous (no Euler flips), then thinned where a straight line will do. One `simulate` is one undo step, presets and copies included (`editor.bundle` squashes the steps it pushes). Settings live with the scene (version 10), so it runs again from them. `render_3d { time }` renders the scene as it stands at that moment.
- **Emitters and particles:** copies of a template thrown in over time from a box, in a cone, with jitter, spin and a size range; they wait hidden (scale 0 with a hold key) until their moment, and are made afresh on each run. Seven particle presets match the 2D generator's styles; `prewarm` starts them mid-flow so the first frame isn't empty.
- **Scatter** (a modifier): copies of the object spread over another object's surface by area, standing on their base along the face's normal, with turn, size range, seed and up-facing faces only. It rebuilds when the surface moves.
- **App:** a Physics section in the 3D panel (role, collision shape, bounce, grip, weight, presets, Simulate and Clear) and Scatter in the modifier stack.
- **MCP:** `simulate` and `add_particles`; `render_3d` takes `time`; `add_modifier` takes `scatter`. There are 75 tools.
- **Smoke and fire** (added 2026-12-21; `three/smoke.ts`, `smoke-sim.ts`, `smoke-voxel.ts`; MCP `smoke`; 3D panel ▸ Physics ▸ Smoke or fire): the settings live on the emitting object (`ObjectData.smoke`). A stable-fluids solver runs in WebGL2 fragment shaders on a grid in a box around the emitter (default 80 cells on the long side, up to 192): semi-Lagrangian advection, buoyancy from heat and weight from smoke, vorticity confinement, noise turbulence, wind, a burst source for explosions, and 40 Jacobi iterations of pressure, with walls where other objects are (closed models filled, open ones as a shell; three-mesh-bvh rays along all three axes), a floor, and open sides and top that smoke leaves through. The 3D grid is stored as tiles of a 2D float texture, so each pass is one draw: about 0.3 to 4 ms a frame here. Flames are fuel that burns into heat and soot. It runs from an empty start as the timeline plays, with exact float checkpoints for scrubbing back, so a frame is the same picture whichever way the playhead got there (checked). Drawing: each frame is copied into a 3D texture with the key light's reach through the smoke in alpha, then ray-marched over the finished picture (quick view, high quality and path tracing alike), cut a cell short of the scene's depth so objects in front hide it. Fires add a flickering point light that the high-quality passes and the path tracer see. Presets: smoke, steam, fire, candle (burns only at the object's top), campfire, explosion. The check: a plume rises about 280 px in 3 s at 3.7 ms a frame, a ceiling spreads it from 200 to 357 px wide, the frame at 2 s repeats after scrubbing, it path traces, and undo removes it in one step.
- **Smoke, left for later:** emitters and colliders that move during the run (the grid takes them where they rest), smoke shadows on objects, smoke that scatters path-traced light (it is drawn over the traced picture, lit by the key light), `.vdb` export, and finer grids than 192 (a sparse grid would be needed).

**Left for later:**
- ~~**Cloth and soft bodies**~~ ("flag waves"): built 2026-12-21 on Jolt in the native core, with a point cache (7g2).
- ~~**Smoke and fire**~~: built 2026-12-21 on a GPU grid instead of OpenVDB (below). **Fluids** still need volumes; styled strand hair is in since Phase 11, simulated hair and fur are not.
- **Scatter:** no density maps painted on the canvas and no scatter inside a volume.
- **Procedural node graph:** not started; the modifier stack and drivers cover the simple cases.
- **Jolt rigid bodies**: Jolt is in the core for cloth (7g2); moving big rigid-body scenes onto it too is left. Rapier in WebAssembly handles a few hundred bodies in a second or two.

## 7g2. Phase 7 status

**Status (2026-12-21):** the goal is met with the denoiser, now Open Image Denoise 2.5.1. Embree 4.5.0 is in for ray-traced bakes and Jolt 5.7.0 for cloth and soft bodies (below); OpenVDB is not in. `npm test` and `npm run test:e2e` (51 end-to-end checks) pass. The goal is two checks: a crash in the core is reported, the document is untouched and a fresh core answers the next request; and a 1024 × 1024 path-traced scene (soft plastic, clear glass, satin metal) renders at 64 samples with Open Image Denoise in 3.9 s, with grain on a flat face of 0.17 (the built-in filter: 4.2 s, 0.31) against 0.79 for 256 samples with the GPU denoise (12.4 s). Notes on what was built:

- **The core** (`native/`, C++20, CMake, MSVC from Visual Studio 2026; `scripts/build-native.mjs`, `npm run build:native`, part of `npm run build` and the e2e build): `sxcore.exe`, a standalone program with a static runtime. Frames on stdin and stdout: two u32 lengths, a flat JSON header (`op`, `id`), a binary payload. Ops: `info`, `denoise`, `crash` (for the isolation test), `quit`. No crash dialogs (`SetErrorMode`).
- **The host** (`src/main/native.ts`): starts the core on first use and again after a crash; rejects whatever was pending with a message saying the document is fine; a stuck request (120 s) restarts it. IPC `native:call` and `native:status`; `window.sxpaint.nativeCall`. Packaged builds carry it in `resources/native`.
- **Denoise** (`PathRender.polish()`): when the last sample is in, the linear composite (before tone mapping, trace size, half floats) and anti-aliased albedo and normal passes of the same view go to the core; the result replaces the GPU denoise in `draw()`. `render_3d` waits for it and reports `denoise: { engine, ms }`; the live preview shows it when it is back. The core's own filter: fireflies clamped to their neighbourhood, lighting divided by albedo, five edge-avoiding à-trous passes (normal, albedo, alpha and variance-scaled brightness stops), albedo multiplied back. About 0.4 s at 1024², 16 threads.
- **Embree 4.5.0** (added 2026-12-21; Apache 2.0, the Windows release, 79.5 MB, SHA-256 checked against GitHub's, in `native/third_party/embree`, which git ignores) is loaded at run time like OIDN (`src/embree.cpp`; built without its headers, the core still builds and says so). The build copies only `embree4.dll`, TBB and the notices (37 MB; the rest of the release is samples). Core 0.2.0 ops: `mesh_build` (positions and indices; the core keeps 16 meshes by handle, the renderer re-sends one it lost), `mesh_free`, `occlusion` (cosine-weighted, stratified hemisphere rays per point), `thickness` (a 30° cone of rays inward per point), `raycast` (distance, triangle, normal per ray). About 83 million rays a second on 16 threads (1M points × 64 rays in 0.77 s). Used for:
  - **Occlusion bakes** (`bake_3d { occlusion }`, paint masks and the occlusion node): ray traced when Embree is there, then smoothed on the surface (5 × 5 texels facing the same way), so the GPU bake's banding from its 96 fixed directions is gone. A torus: same mean (218.5 against 218.7), grain 0.23 levels between texels; 1.1 s against the GPU's 60 ms, once per model. `neighbours: true` lets the other visible objects shade it (contact shadows), which the GPU bake can't.
  - **High to low poly** (`bake_3d { from, cage }`): rays from a cage around the low model find the detailed one; its smooth normal goes into the low model's tangent frame (along u and v of the layout, as the height normals), misses take the nearest hit's. A ball onto a box: the box's front face lights within 1.1 levels of the ball's, against 6.1 before; 12 ms of rays at 1024².
  - **Thickness maps** (`maps: ["thickness"]`, white thick): a 20 px plate reads 36 of 255 (20 of 150 px is 34).
  - **Not used** for the path tracer: on this machine the GPU one is faster. `nativeOptions.embree = false` keeps the GPU and JavaScript ways (tests compare them).
- **Jolt Physics 5.7.0** (added 2026-12-21; MIT, the source release, 20 MB, in `native/third_party/jolt`, which git ignores) is built into the core as a static library (`Jolt/Jolt.cmake`, with GPU compute, debug renderer, profiler and object streams off; AVX2). Without the folder the core builds and says so. Op `softbody`: a triangle mesh in metres, pins, static mesh colliders, settings; the answer is every point on every frame. Edge, shear and distance bend constraints (dihedral bending blew up on fine flat grids), long-range attachments when pinned, pressure for closed shapes, wind as drag on each face along its normal plus a little skin friction, with sum-of-sines gusts. Used for:
  - **Cloth and soft bodies** (`cloth`, the Physics section's "Make it cloth…"): a plane becomes a fine grid (40 squares across, 64 for a drape), a coarse model is split until it can fold; drawn vertices on the same spot are welded for the run. Presets `flag`, `drape`, `curtain`, `balloon`, `jelly`. A 41 × 41 flag over 2 s in about 150 ms; a 65 × 65 drape over a box in about 275 ms; an 866-point balloon in about 120 ms. Pressure is a multiple of the skin's own weight (`pressure` × 20 × weight × g): Jolt's raw n·R·T launched light skins off the screen.
  - **The point cache** (`ObjectData.pointCache`): positions of the drawn model's vertices per frame, in its unit frame, kept in the data store and saved with the scene. Posed renders take the time (`SceneAnim.time`, set by `poseOf` when the scene is `timed()`) and swap in the frame's geometry, so it scrubs, path-traces and exports like keyframes. Before the start it rests; after the end it holds. A cache stops playing when the model or its modifiers change. Cloth draws two-sided.
- **Open Image Denoise 2.5.1** (Apache 2.0; the Windows release, SHA-256 checked against GitHub's, unpacked into `native/third_party/oidn`, which git ignores) is loaded at run time (`LoadLibrary` from `oidn/` beside the core), so the core builds without its SDK. The build copies its DLLs, licence and notices: 53 MB since 2026-12-21, without the HIP and SYCL devices and the SYCL and Level Zero runtimes they need (22 MB). OIDN loads each device only if its DLL is there, so AMD and Intel graphics denoise on the CPU; NVIDIA keeps CUDA. A build deletes those files from an earlier build's `oidn/`. Here it runs on CUDA: about 80 ms at 1024², against 0.4 s for the built-in filter. The RT filter gets `hdr` and `cleanAux` (the guides are rasterised, so noise-free); the firefly clamp runs before either filter.
- **OIDN against the built-in filter**, error against a 2048-sample reference (1024², RMSE 0-255): at 64 samples OIDN ties on soft plastic (1.96 vs 1.90), is better on metal (1.55 vs 1.99) and worse inside clear glass (5.02 vs 4.09); at 32 samples glass is 11.1 vs 7.8. Guides make no difference inside glass (first-hit features add nothing there, as OIDN's docs say). `render_3d { denoiser: "built-in" }` picks the built-in filter for glass-heavy scenes; `auto` is OIDN.

**Left for later:**
- **Glass with OIDN:** guide features from the first diffuse surface seen through glass (follow the delta path, as OIDN suggests) would let it denoise refractions well; that needs the guides traced, not rasterised.
  - *Tried 2026-12-21 and taken out again.* The guides were traced by a copy of the tracer's program: follow clear glass to the first other surface, 4 jittered samples, blended into the raster guides only where a pixel looks through glass.
  - Test scene: a clear ball in front of five coloured cubes, 32 samples, RMSE against 4096 samples. Inside the ball, raster guides 9.84, traced 10.18, built-in 10.35. Centre: 6.29 against 6.15. Rim: 12.45 against 13.11.
  - Traced guides keep the edges seen through the glass sharp, but lose at the rim, where the glass mostly mirrors.
  - Picking reflection or refraction at random made the guides grainy (20.5), and OIDN keeps grain in guides it is told are clean. Letting OIDN filter the guides itself (cleanAux off) gave 9.97.
  - Not worth the extra pass. Raster guides already beat the built-in filter inside glass with something behind it. The case where they lose is glass seen against an empty background, and traced guides change nothing there.
- **Smaller OIDN:** ship only the CPU and CUDA devices (the HIP and SYCL ones are 18 MB of the 75).
- **A CPU path tracer on Embree:** Embree is in (above) for bakes; a CPU path tracer on it would be slower than the GPU one on an RTX 5060. Worth it for scenes too big for the GPU's memory and for machines without a capable GPU.
- **More Embree:** the print check's wall thickness (1500 JavaScript rays) and mesh picking in very dense models could use the core too.
- **Jolt** for big rigid-body scenes (cloth is on it already); Rapier stays for a few hundred bodies.
- **Cloth:** no self-collision, cloth against moving or rigid-body objects (colliders are still), tearing, or a painted pin map; texture seams get split normals.
- **OpenVDB** needs Boost, TBB and Blosc built from source (vcpkg); smoke and fire went to a GPU grid solver instead (Phase 9, 2026-12-21), so it would now only be for importing and exporting `.vdb` volumes.
- ~~macOS and Linux builds of the core~~: not needed; sxpaint is Windows only.

## 7j. Phase 10 status

**Status (2026-12-21):** the goal is met; much of the "beyond" list is still open (below). `npm test` (98 unit tests) and `npm run test:e2e` (49 end-to-end checks) pass. The goal is one check: one document gets a 2D title, a 2D tag stood in 3D as a card, twelve coins poured by physics, a swing keyed on the card and a drum-loop soundtrack (the layout in one `batch` call); it exports as an MP4 with sound, and as a web component (WebM, MP4, poster, React TSX + CSS, custom element, preview page) with the title as an HTML slot at its spot. Notes on what was built:

- **Transactions** (`batch`): many tool calls in one round trip and one undo step, with `"$n.field"` references to earlier answers; a failing step undoes the rest (or keeps it with `atomic: false`). `editor.bundle` now settles pending layer-property edits first, which wait 400 ms to merge.
- **Web components** (`web/component.ts`, `export_web_component`, File ▸ Export web component): the document as a looping video and poster, with chosen layers left out and placed back as HTML slots (box in %), as a React component and a framework-free custom element with native `<slot>`s. It keeps its aspect at any width and shows the poster to people who ask for less motion.
- **2D in 3D** (cards): a plane shows a picture of a 2D layer, trimmed to its pixels, cut out by alpha (also in shadows and the path tracer), saved in the scene's pictures (scene version 11). 3D ▸ Stand this layer in 3D.
- **3D printing** (`three/print-check.ts`, pure and unit-tested; `check_print`, 3D ▸ Check for 3D printing): closed-solid check by edge use after welding, inside-out by signed volume, wall thickness by rays through the solid from sampled points (three-mesh-bvh), overhang share above the bed, pieces, volume and grams of PLA, at the size STL export writes. `fix` gives open shells a solidify wall.
- **MCP:** `batch`, `export_web_component`, `check_print`, and `card` in `add_3d_object`. There are 78 tools.

**Left for later:**
- **2D in 3D:** no drawing strokes straight onto 3D surfaces with the 2D brushes (Grease Pencil); 3D paint covers painting on models. Cards don't follow edits to their layer (make the card again).
- **Video editing:** no clip timeline with cuts, transitions and several audio tracks; one soundtrack and the motion timeline only.
- **Web:** no live three.js / React Three Fiber component (GLB + scene) yet; the component is video-based. Slots are static (they don't animate with their layer).
- **3D printing:** no hollowing, no automatic repair beyond a solidify wall, no supports preview.
- **AR, add-ons, scripting, collaboration:** no USDZ AR preview, plugin format, `run_script` sandbox, or shared editing.

## 7k. Material nodes status

**Status (2026-12-21):** built, the piece Phases 3 and 9 left out. `npm test` (103 unit tests) and the e2e check "material nodes" pass.

- **The graph** (`three/nodes.ts`, pure and unit-tested): 22 node types at first (27 now, see below). Inputs are value, colour, gradient and image. Textures are noise, Voronoi, wave, checker, brick and scratches. Colour nodes are ramp and mix (8 blend modes). Maths nodes are math (9 operations), map range, invert, warp (domain distortion) and blur. One material output drives colour, roughness, metalness and bump. Values and colours convert on their own (grey ↔ brightness). `cleanGraph` checks types, settings, sockets, one output and no loops, with messages that name the fix.
- **Baked, not compiled:** the graph is evaluated a whole 1024 px square at a time and baked into the same maps the texture stack makes. The quick view, the path tracer, unwrap carry-over and GLB export all see it without a second shader path. Bakes are cached by what the graph computes, so moving a node rebakes nothing.
- **The editor** (`three/NodeEditor.tsx`): a panel over the canvas with draggable boxes, curved wires, a 48 px preview on every node and an Add node menu by group. Drag from an output dot to an input dot to connect, and drag a wire off an input to disconnect. Settings sit on the box, and dragging a number's label scrubs it. Every change is one undo step and the object updates at once. It opens from the material section (Use nodes, or Edit as nodes for a texture stack, which becomes the graph it amounts to and looks the same) and from 3D ▸ Edit material nodes.
- **MCP:** `set_material { material: { nodes } }` (`null` takes it off). A graph and a texture stack replace each other. New library materials made as graphs: `veined-marble` (warped bands narrowed to veins), `terrazzo` (warped cells cut into chips) and `leather` (cracks blurred into grain, driving colour, roughness and relief).
- **Shape and image nodes** (added the same day): `edges` and `cavities` come from the object's curvature, `occlusion` from its ambient occlusion, and `surface_noise` is 3D noise over the surface with no UV seams. All four come from the 3D paint bakes over the UV layout (`bake.ts`). `image` puts a picture over the UVs, repeated; it is stored in the document and set from a file in the editor or with `params.file` over MCP. A graph that uses any of these bakes through the paint path (`paint.ts` `composeGraph`), which has the object's geometry. Previews in the editor read the selected object at 48 px. Off an object, edges and cavities read 0, occlusion 1 and pictures grey. New library material: `worn-paint` (red paint worn through to bare steel at the edges, broken up by surface noise, driving colour, roughness and metal).
- **More nodes** (added later the same day; 27 node types now): Voronoi has a third output, `random`, one value per cell, so each chip of terrazzo or each scale of leather takes one colour from a ramp (cells and cracks bake exactly as before). `position` gives 0 to 1 along x, y or z over the object's bounds (y runs bottom to top), from the object-space position the 3D paint bake already has, so gradients run up a shape across its UV seams. `reroute` is a dot that passes a value or colour on.
- **Frames and groups:** a frame is a labelled box around some nodes; dragging its label moves them, and it changes nothing in the bake. A node group is a small graph of its own (`groups`, up to 16) with `group_input` nodes (named; a value or a colour, with a value used when nothing is plugged in) and one `group_output`; a `group` node uses it, with one input per group input. Groups can use other groups. `cleanGraph` refuses a group that holds itself ("Group A holds itself: A → B → A"), loops through groups, a material output inside a group and graphs over 512 nodes once opened out. `flattenGraph` opens groups into plain nodes before the bake, so the evaluator, the cache and the paint path didn't change. Groups and frames save with the document.
- **Editor, second pass** (`three/NodeEditor.tsx`, with the pure edits in `three/node-edit.ts`, unit-tested): Shift-drag on empty space box-selects (Ctrl+Shift adds; Shift-click toggles one), and plain drag still pans. Dragging any selected node moves them all; a node dropped in a frame joins it, and one dragged out leaves. Ctrl+C / Ctrl+V copy and paste the selection with the links between its nodes (at the pointer, one undo step); Shift+D or Ctrl+D duplicates. The wheel zooms about the pointer from 25 % to 200 %, and Home frames every node. Ctrl+J frames the selection (double-click a frame's label to rename it, Delete removes the frame only), Ctrl+G groups it in place and Ctrl+Alt+G opens a group back out; Tab enters the selected group (Escape or Tab leaves, with a breadcrumb and the group's name in the bar). Double-clicking a wire puts a reroute on it. Scrubbing a number updates the object live and is still one undo step. The e2e check "material nodes editor" measures it: box select picks exactly what the rectangle touches, paste of 4 nodes brings their 3 links in one step, a wheel notch zooms 0.690 → 0.802 about the pointer, a real wire drag at that zoom connects, the drawn wire ends 0.6 px from both sockets, and a scrub from 0.12 to 0.87 reached the object on 6 of 6 moves with one undo step. "material nodes groups" checks the new nodes, groups (same picture as the flat graph, 0.00 % changed), the editor's grouping and ungrouping, reroutes and saving.

**Left for later:**
- **Groups:** a group gives one result (a group of nodes that feed two different places outside it can't be made with Ctrl+G), and group inputs are values or colours, not gradients or pictures. Groups belong to one material: there is no shared library of groups across materials yet.
- **Baked:** baking gives a fixed 1024 px resolution with no live TSL shader. A fresh bake of a library graph takes 0.9 to 1.5 s in Node. In the app, texture nodes come from the texture cache, so changing a ramp or a mix reruns only the cheap nodes. The 48 px previews stay instant. A faster path would be the evaluator in the native core or a GPU pass.
- **Editor:** there is no minimap (Home frames all instead), and copied nodes stay inside the app (not on the system clipboard). Typed numbers still commit on Enter or blur; only scrubbing is live.

## 7l. Video editing status

**Status (2026-12-21):** first working version. `npm test` (sequence: 14 unit tests) and the e2e check "sequence:" pass.

- **The model** (`motion/sequence.ts`, pure and unit-tested): a sequence lives in the document's motion settings, with up to 8 video tracks (the top one covers the rest) and up to 8 audio tracks. A clip is an imported video, a picture, a sound, or the document's own animation over a time range (it loops or holds past its end, as the timeline does). Each clip has a start, length, in point, speed (0.1 to 10; length rescales), volume, fade in and fade out. Edits are add, move, trim either edge, split, delete and ripple delete, with insert, overwrite or refuse when clips meet. Snapping goes to clip edges, the playhead and the soundtrack's beats. Transitions sit on a cut between touching clips: crossfade, dip to black, dip to white, and wipe in 4 directions. `framePlan` says what each video track shows at a time; `mixPlan` gives every clip's sound with its gain envelope (fades, volumes, transition ramps). Every error names the fix.
- **Media** go in the asset store the soundtrack uses, by content hash, and are saved inside the `.sxp` with the sequence. There is no format bump: old files have no sequence and open as before, and `readSequence` drops broken parts.
- **Playback:** the playhead runs to the end of the sequence or the animation, whichever is later. While the Sequence view is open and the sequence has pictures, the stage shows the cut: one video element per clip on screen, played along and re-synced when it drifts by 0.2 s, seeked when scrubbing, with the next clips cued up. Sound plays from the same mix plan as the export.
- **Export:** WebM, MP4 and GIF render the sequence when it has clips, with the mix rendered offline (48 kHz stereo, the soundtrack included). Since 2026-12-23 nothing is recorded in real time: every frame is drawn and encoded with its own time (`encode.ts`, WebCodecs; `container.ts` writes the WebM or MP4), and a video clip is waited for until it really shows the frame asked for. A busy computer makes an export slower, never different.
- **The view** (`motion/SequenceView.tsx`, the film button in the timeline): one row per track with hide and mute, clips as bands with names and waveforms, drag to move (Shift turns snapping off, drag up or down to change track), drag an edge to trim, S splits at the playhead, Delete removes and Shift+Delete ripples. A clip's speed, volume, fades and its transition into the next clip are set in the bar above the tracks. Every gesture is one undo step.
- **MCP:** `edit_sequence` (ops: add_clip, add_track, remove_track, move, trim, split, remove, set_transition, set_audio, set_speed, set_track, clear; `$N` names what an earlier op made; one call is one undo step, and a failing op changes nothing) and `get_sequence` (tracks, clips, transitions, media, what plays at a time, and a picture of the program).

**Left for later:**
- **Speed** changes pitch with the playback rate: there is no time stretch that keeps pitch, and no reverse or speed ramps.
- **Pictures in clips** can't be moved, scaled, cropped or keyframed (they fit inside the frame), and there are no titles, effects or colour on clips. The sequence uses the document's frame size and frame rate.
- **Real-time export:** videos are played, not decoded frame by frame, so a slow disk or a heavy document can drop frames, and a clip that starts from a cold seek can show its first frame a few frames late. WebCodecs encoding with a muxer would make it exact.
- **The view** has no thumbnails along video clips, no multi-select drag, no slip or roll trims, no audio-only crossfades and no zoom beyond fitting the whole sequence.
- **Media in the file:** every video is stored inside the `.sxp`, so big videos make big files. Linked media and proxies would fix that.

## 7m. Subsurface scattering status

**Status (2026-12-21):** built. Light goes into wax, skin, jade, soap and milk, spreads inside and comes out elsewhere, softer and in the colour of what is under the surface.
- **Material:** `subsurface` (0 to 1), `subsurfaceRadius` (how far light goes inside, in px; it scales with the object like glass thickness) and `subsurfaceColor` (the colour light takes on inside; the surface colour if none). Library presets `wax`, `jade`, `skin`, `soap` and `milk`. In the panel: Material ▸ Subsurface and Scatter distance.
- **Quick and HQ views** (`renderer.ts`): two terms added to each light, using the light's colour before shadows. A wrap term lets light soak past the shadow line, in the subsurface colour. A back term lets light behind the object glow through toward the eye, in the subsurface colour squared, because that light went furthest. The back term is full across a thin object and only at the rim of a thick one: `exp(-size / (8 · radius))`, set per draw from the object's world size (`fitSubsurface`).
- **Path tracer** (`sss.ts`, `pathtrace.ts`): a real random walk. The surface becomes a clear refracting skin (transmission = subsurface), and inside it sits a fog twin: a welded copy of the mesh in world space, inset a little, with density 1 / radius and a per-step albedo from Chiang 2016's inversion of the subsurface colour (`scatterAlbedo`). A mirrored model's faces are flipped back outward. Open meshes, planes, cards, point-cache objects and glass get no fog.
- **Tracer patches** (all or nothing; the tracer runs unpatched if any anchor is missing):
  - Fog particles had no medium set, and the "attenuate inside a surface" step tinted every walk black after its first step. This was the main bug: the balls rendered grey and dark at 0.18 instead of 1.2.
  - Fog steps get their own budget of 48 that doesn't count as bounces. 48 matches 160 within 1%; 16 starts to lose the deep colour.
  - A walk inside a fog no longer counts as a transmissive ray, so a path that leaves the fog sees lights, not the transparent background.
  - Shadow rays no longer skip fog surfaces (the fog material packs castShadow off).
  - The stratified random table wraps its rows (with a golden-ratio shift each lap), so long walks don't read past it into constants.
- **Cost:** subsurface objects trace 15 to 25 times slower than plain ones. A 720 × 400 frame at 128 samples takes about 80 s with three subsurface objects, and 3 s without. The GPU waits for each group's longest path, and most of that time is spent crossing the skin and the fog and bouncing inside the skin, not in the walk.
- **Checks:**
  - Unit: albedo inversion, inset welded fog, mirrored fog faces outward, open surface, radius scaling.
  - e2e "subsurface": in the quick view the skin's shaded edge is warmer than a plain ball's. Path traced, the skin is solid (no clear pixels) and warm (242, 158, 130 against 246, 199, 174). One undo step.
  - Every path golden still matches exactly.
- **Found with it:** three-gpu-pathtracer's scene generator adds a group per mesh on every rebuild and never clears the old ones, and the BVH is built over those groups. After a scene with more meshes, later path renders lost whole objects. `setScene()` in pathtrace.ts clears them first. The subsurface check renders a six-object scene before its own to keep this fixed.
- **Sequence export:** a video clip seeked ahead to its first frame is drawn at once while its player starts, instead of waiting up to 0.3 s and dropping the frames in between. On a busy machine the whole video had come out about 0.35 s behind its sound.
- **Left:** speed (a diffusion profile for thin regions, or a cheaper skin); per-channel radii, as Blender's are; subsurface in the bake and print previews.

## 7n. Materials from words and photos status

**Status (2026-12-21):** built. Both are `set_material` options and sit in the Material panel, under the library list.
- **From words** (`describe.ts`, `set_material { describe }`, the panel's "Describe it" box and Make): "dark brushed steel", "worn blue paint", "frosted green glass", "very glossy white ceramic", "rust red car paint", "translucent pink soap".
  - The last material noun picks a library material (74 nouns: metals, glass, stone, wood, plastics, fabrics, paint…). Saved materials count as nouns by their names.
  - A noun before it that is also a colour or a describing word is that: "gold plastic" is plastic in gold. A describing word that names a material with the noun picks it: "worn … paint" is the worn-paint graph.
  - Colours: 70 names and hex codes, shaded by dark, light, pale, deep, bright, muted, dusty and pastel. Two colours together blend ("rust red"). A pattern takes the colour where it used the material's own colour (worn paint keeps its steel); otherwise every colour in it is recoloured at its own lightness. Stone, wood and leather take colours quieter. Light scattered inside (subsurface) takes the colour too. On glass a colour is the tint through it.
  - 25 describing words (and 62 more that mean the same): glossy, matte, satin, polished, rough, smooth, wet, lacquered, brushed, metallic, pearlescent, iridescent, fuzzy, translucent, clear, opaque, frosted, glowing, worn, bumpy, hammered, grainy, cracked, mottled. Very and slightly scale the next word; not turns it round.
  - The answer says which words were understood and which were ignored. No model and no network: the same words always give the same material.
- **From a photo** (`photo-material.ts`, `set_material { photo | photo_layer }`, the panel's "From a photo…"):
  - The centred square of the picture, at its own resolution up to 1024 px.
  - Its lighting is taken out: brightness blurred broadly (mirrored at the edges) and divided out.
  - It is made seamless by blending it with itself shifted by half, across and then down. The shifted copy shows at the edges, where it runs on across the wrap.
  - Relief comes from the fine detail of brightness. The node graph puts on the tile as colour and the relief as bump, with roughness around the material's own that is rougher where the relief is low. `photo_repeat` (default 2), `photo_flatten`, `photo_bump`.
  - Given with `describe`, the words set the rest (metal, gloss). One undo step.
- **Checks:**
  - Unit: 6 for the words (head nouns, scaling words, glass tint, worn and recoloured graphs, hex colours and ignored words, the same result every time) and 4 for the photo (no seam across the wrap, lighting taken out, mid-grey relief, a valid graph).
  - e2e "material from words and from a photo": steel, worn blue paint and green glass from words; a brick photo lit from one side on a cube shows bricks and mortar; from a 2D layer; a missing file; one undo step; the panel's box makes gold.
- **Found with it:** path-traced glass doesn't tint the canvas behind it. A ray that leaves through glass ends at the transparent background with no alpha, so the 2D picture under the 3D layer shows through untinted. Tinted glass shows its colour only on 3D things behind it and in its caustics. Fixing it needs the transmitted tint as its own channel that multiplies the layers below.
- **Left:** a material from words by a language model, for words the table doesn't know; a photo's roughness and metal read from the picture, not set from words; a normal map from a photo pair or from depth.

## 7o. Phase 11 status

**Status (2026-12-22):** built. The man imports into Unreal 5.8 with his own skeleton, but he hasn't been walked around in the user's level yet (the editor was closed), so the goal itself is still open.
- **Bones and animations out and in** (`skeleton-export.ts`, `skeleton-import.ts`, `gltf-combine.ts`): GLB, glTF and FBX with skin weights and an animation per action, Unreal bone names, a root bone on the ground, all parts as one skeletal mesh.
- **Game versions** (`game_version_3d`, `game-mesh.ts`, `simplify-lod.ts`): one triangle budget over all parts, new UVs, and normal, colour, roughness and metal baked from the original. `export_3d { lods }` writes lighter files.
- **Rigging** (`body-weights.ts`, `hand-fit.ts`, `weight-mode.ts`): finger bones found in the mesh, weights that go by the way through the body, weight painting. Auto-rigged legs now have knee guides (`knee_pole.L/R`), and a two-bone chain with a pole is solved directly: before, a knee could fold backward, or turning it forward spun the whole leg.
- **Materials**: metal, glass, lacquer, cloth and plastic come back from a GLB as they left, and Unreal picks matching materials.
- **Character tools** (`character_3d`, the Character section; `character-shape.ts`, `hair-grow.ts`, `garment.ts`): build and face sliders, hair, beards and brows, ten kinds of clothes.
- **Checks:** 187 unit tests pass. The man went from 1.55 million to 79,281 triangles (LODs 39,077 and 19,217). A headless Unreal 5.8 import gives one skeletal mesh 184 cm tall, 50 bones, 15 materials, Idle (4 s) and Walk (1.05 s, in place, about 108 cm/s), and takes both LODs.
- **Speed target:** the 1024 px path-traced icon took 5.5 s against 5 s while another program used about 70% of the GPU. Rerun on a quiet card on 2026-12-23: 4.4 s, so the target holds.
- **Left:** the walk in a real level; long hair is rigid to the head (no hair physics); a dressing call on a very detailed character takes 5 to 15 s.

## 7p. Phase 12: body and panel tools

**Why:** the Kestrion R's body had to be computed by an outside script, because sxpaint had no way to draw a smooth, controlled surface, and no way to cut a door out of one. This phase puts both in the app, for car bodies and anything else with panels: appliances, helmets, cases, furniture.

| Part | What it does |
| --- | --- |
| 12a Surface from curves | A smooth surface through two or more section curves, with guide curves across them. Curvature runs on through every curve. Points or whole curves can be marked sharp. Mirror, thickness, end caps. The curves stay on the object and can be moved. |
| 12b Sharp edges | A crease weight per edge (0 to 1) on any model. Subdivision, multires and shading keep creased edges sharp. |
| 12c Reflection check | Zebra stripes and a curvature picture over the view, and a check that measures bumps in pixels and degrees and says where they are. |
| 12d Cut a panel | An outline cuts a door or hood out of a body: an even gap measured along the surface, rounded edges, real thickness, an inner side, a jamb or a closed bay behind it, and a hinge that opens it (and can be keyframed). |
| 12e Tools | MCP: `surface_3d`, `cut_panel`, `check_surface`, and `crease` in `edit_mesh`. Panel: a Body section. |

**Done when:** a small car body with one opening door and one opening hood is made with these tools alone, over MCP, and the reflection check finds no bumps outside its sharp lines.

**Status (2026-12-23):** built, and the goal is met.
- **Surfaces** (`loft.ts`, `surface_3d`): the curves stay on the object, so single points can be moved later and its openings are cut again.
- **Sharp edges**: `crease` in `edit_mesh` and a Crease button; kept by subdivision, saving and undo, and drawn blue in edit mode.
- **Reflection check** (`surface-check.ts`, `check_surface`): stripes, curvature and bump pictures. A rounded feature line counts as design, a dent on it does not.
- **Panels** (`panel-cut.ts`, `cut_panel`): doors on both sides at once, hoods with a closed bay, straight or tilted hinges, an Open slider that can be keyframed.
- **Trial:** a 1,175 px long coupe body from 11 curves, with two arches a side, two doors, a hood, side glass and a windshield, made over MCP. The check found 0 bumps on every part (worst 0.49 degrees; the limit is 0.5). The body takes about 1.5 s and each cut 1 to 2 s.
- **Know this:** a rounded line needs faces of about a fifth of its radius (`detail`) to come out clean. The trial's first version, with 9 px faces, had bumps up to 3 degrees.
- **Left:** panels can't be cut from a body bound to a rig; a body with modifiers is turned into a plain mesh by the cut, so its curves can't be edited after.

## 7q. Phase 13: sharp textures, real raised detail, and a computer you can still use

**Why:** node materials and textures are baked at 1024 px and the path tracer shrinks every picture to 1024 px, so surfaces blur up close. Relief is only shading: outlines stay flat. And heavy work can fill the graphics card and every processor thread, which makes the whole desktop stutter.

The computer it is tuned on: Ryzen 7 5700X (8 cores, 16 threads), 32 GB RAM, GeForce RTX 5060 with 8 GB, of which other programs already use about 3.3 GB. Three screens: 2560x1440 at 144 Hz (the main one) and two 1920x1080 at 60 Hz.

| Part | What it does |
| --- | --- |
| 13a Live materials | Node graphs and texture stacks compile to a shader and are worked out per pixel, so they stay sharp at any zoom. The path tracer and exports get the same graph baked on the graphics card at the size the view needs. New outputs: height, clear coat, glow, opacity. |
| 13b Raised detail | Displacement: the surface is split finely where the view needs it and moved by the material's height. Real outlines and shadows in every view, the path tracer and exports. No cracks. A triangle limit. |
| 13c Texture sizes and tiles | Every picture is as large as the view needs, up to 8192 px, within a video memory budget; the path tracer no longer shrinks them. Painted models can use 1, 4, 9 or 16 texture tiles. |
| 13d Staying out of the way | Gentle, Balanced (default) and Full modes. Graphics work in short slices with rests between, fewer processor threads at low priority, a video memory budget, and a clean recovery when the graphics driver resets instead of a blank picture. |
| 13e Panel, tools, checks | All of it in the panel and over MCP, and a measured check of how smooth the desktop stays during a render. |

**Done when:** a wall of node-made bricks is sharp at 16 times zoom and has a real brick outline in a path-traced render, and in Balanced mode:

- another program's small graphics job waits under 20 ms (99th percentile) during a path-traced render. Before this phase it was 50 ms, against 1 ms with sxpaint idle.
- sxpaint's own window never stops answering for more than 100 ms, also during the first path-traced render (27.7 s before, nearly all shader compiling) and while a node material is edited (about 1.9 s an edit before).
- the desktop keeps at least 90% of its frames, with no gap over 100 ms. The old code already passed this one, so it only guards against getting worse.

**Status (2026-12-23):** built. The brick wall is sharp and has a real outline, and every number is met but one: the first path-traced render of a launch can hold the window for up to 0.11 s, the goal is 0.1 s.

| Measured on the computer above, old and new in turns | Before | Gentle | Balanced | Full |
| --- | --- | --- | --- | --- |
| Another program's wait for the card during a path trace (99th percentile) | 93 ms | 12 ms | 12 to 14 ms | 26 to 36 ms |
| Finished path-traced render, 1024 px, 64 samples | 7.4 s | 14 to 15 s | 9.1 to 10 s | 6.7 s |
| Longest the window stands still during it | 0.42 s | 0.04 s | 0.06 s | 0.04 s |
| First path-traced render of a later launch: time | 3.0 s | | 3.7 s | 3.3 s |
| the same: window stands still | 1.2 s | | 0.1 s | 0.1 s |
| First path-traced render after an install: time | 14.7 s | | 10.4 s | 10.2 s |
| the same: window stands still | 12.9 s | | 0.11 s | 0.12 s |
| Editing a node material: window stands still | 1.6 s | 0.02 s | 0.02 s | |

- **Live materials** (`node-shader.ts`, `node-bake.ts`): 0.7 to 1.2 ms a frame at 1080p. The path tracer and exports get the graph baked at the size the view needs.
- **Raised detail** (`displace.ts`, `displace-seams.ts`, `relief.ts`): `displacement` in `set_material`, Raised detail in the panel.
- **Textures and tiles** (`texture-fit.ts`, `path-textures.ts`, `tiles.ts`): up to 8192 px within the budget, 1 to 16 tiles.
- **Power** (`shared/power.ts`, `slices.ts`, `path-lane.ts`): Power in the panel, `power_3d` over MCP. `tests/perf/desktop.mjs` measures all of the above.
- **Know this:** Gentle and Balanced are slower than the old build on purpose. How large textures get depends on what other programs leave free of the card's memory. Very short slices cost more than they give: every draw has a shortest time of its own.
- **See-through objects in the path tracer** (fixed the same day, `averageCovered` in `pathtrace.ts`): the library averaged its samples with the coverage divided out, while every step after it expects it multiplied in. Half-clear objects came out nearly solid, tinted glass showed no tint, and every path-traced object had a thin white rim. Opacity now matches the high-quality view to about 0.01, tinted glass colours what is behind it like a film (exact over white; over a dark canvas it looks lit), the denoiser smooths the coverage of see-through things too, floor shadows reach right up to the object, cut-out holes are the size they should be, and a path-traced `region` is no longer stretched. Files with see-through objects or glass render differently from before.
- **Left:**
  - Raised detail: groove walls look combed at 3 times zoom, the first raise of a painted object stalls about 0.2 s, a height painted over several tiles isn't raised, and sculpted or cloth models need unwrapping first.
  - Four tiles at 4096 px are heavy: a stroke takes about 6 s, a new layer about 22 s.
  - An edit made in the same layer during a long paint job can end up in that job's undo step.

## 7r. Phase 14: beat the Blender wheel (built 2026-12-23; the user still has to compare the wheels)

**Why:** on 2026-12-23 the same prompt, a carbon fibre wheel rim, was built in Blender and in sxpaint. Blender's was better and done about 20 minutes sooner. Its build scripts were read to find out why; the ideas below are rebuilt our own way.

| What Blender's wheel had | sxpaint today |
| --- | --- |
| Every carbon thread shines along its own fibres, so the weave flips from light to dark | `anisotropy` exists, but the path tracer ignores it (its reflection code uses one roughness for both directions) |
| A smooth lacquer over a bumpy weave | Already the same: the coat ignores the relief under it |
| Every hard edge gets a soft highlight in the shading, with no extra triangles | Edges have to be modelled: 2.7M triangles against 443,000 |
| The model is built inside the program by a script with ready helpers (turned parts, bevelled plates, bolts, text on a circle) | Built outside with a separate script, then simplified and imported |
| Soft boxes that fade at their edges, lights that touch only the wheel, a dark studio, a stand | One panorama picture as light, no light linking |
| All views in one quick low-size batch, then finals at 2560x1440 in 33 s each on average, using the card's ray tracing hardware | One view at a time; finals at 1920x1440 in about 103 s each, no ray tracing hardware |

| Part | What it does |
| --- | --- |
| 14a Real materials | Direction-dependent shine in the path tracer, with a direction per texture point. Soft edges in the shading. Ready carbon cloths. **A full metals library** (asked for 2026-12-23, for all later work): every pure metal in practical use, the common alloys (steels, brasses, bronzes, golds, aluminium, titanium, nickel and others), each with its own colour, and finishes that go on any of them: polished, satin, brushed, turned, blasted, cast, hammered, anodised, heat-tinted, plated, painted, worn, aged. Imported textures repeat in the quick view. |
| 14b Workshop | A script tool inside sxpaint with a parts kit: turned parts, bevelled plates, bolts, knurls, threads, engraved and printed text on lines and circles, copies round an axis, marked sharp edges, several materials on one object. Parts take sizes and a shuffle, so two objects never come out the same. |
| 14c Studio | Soft boxes with faded edges, lights linked to chosen objects, dark and light studios, stands, saved cameras, and one call that renders every camera small on one sheet. |
| 14d Finish check | A checklist the AI gets over MCP before it calls an object done: a strong first view, an accent colour, markings, small hardware, a finished back, something to stand on, clean edges in close-up. |

**What was built:**

- **Materials:** fibre-directed shine, worked surfaces (brushed, turned, blasted, cast, hammered, five carbon weaves, scratches, tarnish, heat colours) and soft edges, in the path tracer without extra triangles; 129 metals, alloys and coatings in 16 finishes, called by name ("turned black anodised aluminium"); 11 cloths. Pure metals use published colours where there are any; most alloys are set by eye.
- **Workshop:** `build_3d` runs a script in a closed-off worker. The panel shows its sizes as sliders, a Shuffle button and the script itself. Since 2026-12-23 a script can also paint its parts point by point (`paint`, `mesh` colours) and set a shared box (`frame`), so a character can be built from several scripts that line up.
- **Studio:** `set_studio` (dark, light, dramatic, warm; shuffled on request) and `render_views`. The light is worked out from a short text that is saved with the scene, so no file is needed.
- **Finish check:** `check_finish`, ten lines, and the MCP instructions now tell the AI what a finished object needs, so it doesn't have to be asked.
- **Not built:** lights linked to chosen objects. The dark floor reflects little instead, which gives the same calm background. Worked surfaces and soft edges are not written into exported model files.

**Second round (2026-12-23).** The user compared the wheels and Blender's still won. What closed the gap:

- The dark studio lights warm from above and the right and cool from the left and behind; it was all white. The floor is darker, and no light sits at the horizon for it to mirror.
- A new tone curve, AgX with more contrast (`agx-contrast`).
- Carbon threads differ more from each other and stretch their highlights further.
- The denoiser's guide pictures are averaged from 16 shifted looks. They were speckled where cloth is finer than a few pixels, and the denoiser kept that grain. 64 samples now do what 128 did not.
- `render_views` goes up to 2560 pixels wide.
- The wheel's spokes became broad cut faces, which show the cloth; the channels hid it.

**Third round (2026-12-23).** Blender's still won: carbon, reflections and spoke shape, in a review the user sent.

- **Lights at a distance** (`near-light.ts`). Surroundings were endlessly far away, so a flat face was all light or all dark. A studio's lights now hang 2.8 times the object's radius off (`near` in the studio's text), in the quick view and the path tracer alike, with the tracer's light picking corrected for it.
- **Blended solids** (`workshop/form.ts`). `form()` makes a solid from a distance, so parts run into each other with true fillets. It works on a fine grid, shades from the distance itself, and then drops the triangles flat areas don't need.
- Cloth wanders a little, as laid by hand, and the lacquer over it ripples very slightly.
- The dark studio has a trace of bloom. Anodised metal is smoother.
- The wheel's centre is one moulded piece: five crossed pairs of blades, pinned where they cross.

**Fourth round (2026-12-23), for a skeleton watch.**

- **Depth of field.** A view in `render_views` takes `blur` and `focus`. The blur comes from the tracer's own lens.
- **Fine detail behind glass.** The denoiser was told what the glass looks like, not what is behind it, so it wiped out print and brushed lines under a crystal. Its guides are now traced through clear glass and through the lens (`path-guide.ts`).
- **A `jewel` studio and own soft boxes** (`set_studio { boxes }`): black polished metal needs something bright to show on every side.
- **`.fine(edge)`** in `build_3d` scripts: more points before a bend, so a bent flat part doesn't break into facets.

**Done when:** a new carbon wheel, made only with sxpaint's own tools, is put beside the Blender one and the user picks ours; its first complete view is there within 10 minutes; and it has under 600,000 triangles.

**After it:** our own render engine on the card's ray tracing hardware. First a small test that measures the speed, then the decision to build all of it.

## 7s. Phase 15: our own render engine (built 2026-12-23)

The test is a small C++ program with its own shader, DirectX 12 with ray tracing in a compute shader (DXR 1.1). It is in `.test/engine` (not in git, not in the app). Same watch (180 parts, 505,476 triangles), same view, same light, 960x720, 192 samples, plain materials in both engines, today's engine at full power:

| View | Today | New | Faster |
|---|---|---|---|
| Whole watch | 24.7 s | 0.25 s | about 100 times |
| Close on the gears, through glass | 65.9 s | 0.84 s | about 80 times |

The finished engine, with every material, light and the desktop kept free (balanced): a perfume bottle on a carbon tray, 960x720, 256 samples, takes 0.73 s to trace; the old engine takes 53.5 s, 73 times as long.

- **Getting ready:** 0.2 s for the ray tracing trees of all objects; 0.3 ms for the top tree, which is all that is made again when an object moves. The first picture came 0.95 s after the program started.
- **The desktop:** the longest single piece of work on the card was about 5 ms, on a queue of its own. With pauses between samples the same pictures took 1.5 to 3 s.
- **Is the picture right?** With the glass taken off, both engines give the same picture (correlation 0.9997 and 0.9998). One floor point was also worked out by hand. The new engine gathers light in two separate ways that agree within about 2%.
- **Found in today's engine:** it loses light on shiny things behind glass; the brightest parts come out up to about half as bright. Part of the reason: after passing glass it weighs the light it finds by the chance of the glass, not of the surface that sent the ray. The rest is not explained yet.
- **Not in the test:** textures, craft patterns, soft edges, fog and subsurface, depth of field, point, spot and panel lights checked against today's engine, the denoiser, cancel and progress. These will cost some of the speed; today's engine loses about 28% with full materials.

**What was built (2026-12-23), after the user's go:** the engine is the default for every path-traced picture on cards with ray tracing. The old one stays for cards without it, and takes over by itself if the new one fails.

- **Where it is:** `native/shaders/trace.hlsl` (the light), `native/src/tracer.cpp` (DirectX 12, in a second `sxcore` process of its own), `three/path-native.ts` (hands scenes over; only what changed is sent) and `pathtrace.ts` (picks the engine). `scripts/build-shaders.mjs` compiles eight versions, so a scene pays only for what it uses. `render_3d` answers with `tracer`, the engine that made the picture.
- **Materials:** everything the old engine had: textures, node materials, worked metals and cloths, soft edges, coats, velvet, thin film, glass with colour and depth, half-clear things, skin and wax as a real random walk.
- **Lights:** panels, discs, spots, suns, bulbs with a size, surroundings, near studio lights, depth of field, drop shadows, regions, shadow-only pictures.
- **Working with it:** grain removal, cancel (under 50 ms), and the power modes. 1024 samples at 320x240 take 1.0 s at full power, 1.1 s balanced, 1.6 s gentle.
- **Is it right?** In an evenly white room, white things must look white. Matte, metal and gloss come back within 0.4% of what their shading formulas give by hand (a matte ball keeps 96 to 98%, by its formula); clear glass at 100% (the old engine lost 22%); frosted glass 98 to 100%; skin 94 to 100%. The colour picked for skin and wax is now the colour shown (it came out 25 to 45% too dark).
- **Fixed in the old engine on the way:** it lost up to half of the direct light on rough things, and shadow-only pictures crashed with skin-like objects.

**The live view:** with "Path traced" chosen, the canvas now shows traced pictures while something moves. Small clean pictures follow each other (about 11 a second for the test scene at 800x600, balanced), the window stays at full speed, and the sharp picture is there about a third of a second after letting go. The live pictures get smaller when a scene is heavy; if that isn't enough, the quick preview takes over while moving. `scene-layer.ts` (`goLive`, `follow`).

- **How it got fast:** the grain is taken out inside the engine's own process, so nothing goes back and forth (`rt_read` with `clean`); the denoiser's filters are kept between pictures; live and full pictures share the same textures on the card.
- **Left for later:** rough metals are a little darker than real ones (light that bounces twice inside the roughness is lost, in both engines); several cards at once; samples placed where the grain is.

## 7t. What comes next (the user's list, 2026-12-23)

The user wants the remaining gaps closed and existing features made production quality, with geometry nodes first.

**1. Geometry nodes, Phase 16.** A complete way to build shapes from nodes, not a few of them. What helps already: the material node editor (groups, frames, copy and paste, a worker of its own; its wires carry only values and colours, and a graph stops at 64 nodes, so both have to grow), modifiers, `build_3d` and its parts kit, the scatter modifier, and an engine that draws thousands of copies of one mesh for the memory of one.

| Step | What it delivers | Done when |
| --- | --- | --- |
| 16a Core | The data that flows (meshes, curves, points, instances, and values per point, edge, face or copy), a graph that only redoes what changed, off the main thread, undo and save | A graph of 30 nodes answers a slider within 50 ms; old files open unchanged |
| 16b Nodes | Shapes; curves (line, circle, spiral, from a drawing, resample, trim, fillet, curve to mesh, fill); points on faces, in a volume, on a grid; instance on points, realise; extrude, inset, bevel, subdivide, boolean, solidify; transform, set position, merge, separate, delete by selection; noise, random, maths, ramps, attributes, nearest surface, ray cast; material by selection; text | Every node has a test with a worked-out answer |
| 16c Groups | Inputs shown as sliders in the 3D panel, groups inside groups, a library of ready ones (fence, chain, rope, bolts on a circle, rocks, foliage, city block, cables), repeat and simulation zones | One group used on three objects with different sizes |
| 16d Everywhere | The graph as a modifier on any object, copies kept as copies in the quick view (which draws every object on its own today), in the engine and in GLB export, keyframes on inputs, MCP tools to make, change and explain a graph | A field of 100,000 copies turns live |

Built; see 7u.

**2. The rest of the list, checked against what exists:**

| Asked for | Today | Gap |
| --- | --- | --- |
| Progressive rendering, denoising, faster viewport | Built (7s) | |
| Adaptive sampling | No | Stop where the picture is clean already |
| Several cards | No | One card only; needs a second card to test |
| Memory management | A limit for the engine's textures and meshes, oldest go first | Scenes larger than the card |
| CPU rendering | Embree only for baking | A comparison, and rendering without a card |
| Procedural textures, displacement, subsurface, anisotropy, presets | Built | |
| Layered materials | Coat, painted layers | Free mixing of two whole materials by a mask |
| Sculpting, unwrapping, mesh editing, curves, subdivision | Built | Retopology that follows edge flow, with guide curves |
| Passes | Beauty, alpha, depth, normal, shadow, occlusion, object ids, masks | Cryptomatte, light by kind (direct, bounced, gloss, glass), custom values |
| Path-traced animation | Frames use the high-quality passes | The new engine is fast enough to trace every frame: offer it in exports |
| Render queue | One job at a time in order, variants in one call | A queue one can see, sort and pause; whole folders of files |
| EXR | Read only | Writing, with all passes in one file |

## 7u. Phase 16: geometry nodes (built 2026-12-23)

All four steps of the table in 7t are built.

- **The graph** (`three/geo/`): meshes, curves, points and copies flow through it, with values on points, edges, faces, corners, curves and copies. Values are worked out on the geometry of the node they go into, as in Blender. It runs in a worker of its own and redoes only what a change reaches: a slider in the middle of a 30-node chain answers within 50 ms (a unit test keeps it so).
- **172 kinds of nodes**, each with a test whose answer was worked out by hand; a test fails when a node is left out. Among them groups in groups, repeat, for each and simulate.
- **The editor** (3D ▸ Geometry nodes): search by meaning, wires dropped in the open offer what fits, sums in number boxes, groups made and opened with Tab, frames, a look at any node's result, and per-node time and counts.
- **16 ready-made graphs** (`library.ts`), each also usable as one node inside another graph.
- **Everywhere:** a step in any object's modifier stack, with its inputs as sliders. Graphs are saved once however many objects use them. Copies stay copies on the canvas, in the engine and in GLB files (`EXT_mesh_gpu_instancing`; `copies: "meshes"` for programs without it); a field of 100,000 turns live. Keyframes and expressions on inputs, assets that keep their sliders, physics against what a graph made, unwrapping, painting, sculpting and mesh editing on top, and "Turn into models".
- **For the AI:** `geometry_nodes`, `explain_geometry`, `list_geometry_nodes`. A value that would do nothing is refused with the reason.
- **Better on the way:** bevels round truly and are much faster on big meshes, a rim wider than its patch narrows instead of folding, the flat ends of cylinders reach a graph as one face instead of a fan of slices, duplicated 3D layers keep their objects' keyframes, and a new "size of the pieces" way to cut meshes.
- **Left for later:** volumes as a kind of geometry, hair curves that render as strands, and simulation nodes for cloth and particles (the physics tools do those).

## 7v. The 3D space (built 2026-12-23; the user tried moving round in it: "feels good")

The user showed Blender's window and asked for "like Blender even inside". First delivery: moving through the scene.

- `three/space/`: `fly.ts` (the free camera, pure maths), `move.ts` (move/turn/size maths, Blender's axes: X right, Y away, Z up), `draw.ts` (looks, grid, outline, picking), `engine.ts` (window, mouse, keys, frame loop, real-light loop), `open.ts` (start scene, adding), `Place.tsx` (position/turn/size fields), `SpaceView.tsx`.
- It shares the layer's own meshes (`SceneLayer.showIn/drawFree/traceFree`), so there is no second copy on the graphics card. While it is open the canvas picture of that layer waits, and is drawn when it closes.
- Measured with the dwarf (3.85M triangles, RTX 5060): 6.9 ms between frames in grey, lines and colour (the screen's own 144 Hz), a pick 11 ms, picking up a part about 30 ms, real light 11.5 clean pictures a second while turning, first real-light picture 5 s. The space opens in under a second; the file itself takes about 11 s to load.
- Second delivery, the same day: workspace tabs and the mode menu, with the canvas's own tools working inside.
  - `three/lens.ts`: a stand-in camera set only while one call runs (`scene.through(lens, fn)`), so edit, sculpt, paint, weights and pose use the space's view while the MCP tools keep the scene's own camera.
  - `space/tabs.ts` + `SpaceTabs.tsx` (tabs, modes, node strip), `space/modes.ts` (pointer and keys of every mode), `space/shape-job.ts` (extrude, inset, bevel, loop cut following the pointer), `space/wires.ts` (edges on the graphics card, with hidden lines), `space/UvPanel.tsx` + `uv-math.ts` + `uv-lines.ts` (the flat picture).
  - Measured on one 218,000-triangle fur cuff of the dwarf, whole scene shown: 6.9 ms between frames in every tab; Modeling opens in about 0.7 s, the others in about 0.2 s. The flat picture took 39 s when drawn with canvas lines, 0.2 s on the graphics card.
  - Put right on the way: unwrapped islands came out squashed (each side of the picture was stretched to full), a rounded edge ended in a fan of slivers instead of a clean side, a brush did nothing on a plain cube (it gets points for it now), and a cube looked soft-edged until its first edit (cubes added in the space are `sharp`; others keep their soft edge).
- Not yet: MCP tools for the space, vertex paint (there are no painted point colours to work on), sliding a loop cut after it is made, seams and pinning on the flat picture, a reference photo behind the scene, worlds (ground, mountains, forest, fog, snow).
- Fixed after it (an older fault): video exports lost frames while the recorder warmed up, so later pictures came up to 0.4 s late. Exports are encoded frame by frame now; see Export in the sequence section.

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

1. **Platforms:** ✅ decided 2026-12-21: **Windows only.** No macOS or Linux builds are planned.
2. **GPU:** which GPUs must path tracing support? OptiX only runs on NVIDIA; CUDA and HIP cover more.
3. **AI 3D generation:** local only, or are cloud models allowed (opt-in)?
4. **Order after Phase 0:** Phases 1 and 2 are the recommended next steps. Should rendering (Phase 3) move earlier?
