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
```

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

For Claude Desktop, Cursor and other clients, see **AI → Connect an AI** in the app or [MCP.md](MCP.md). That covers all 29 tools: shapes, SVG, real brush strokes, text, fills, gradients, filters, layers, 3D objects and lighting, undo, and save and open.

## Features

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
- 3D doodles: draw an outline and it extrudes, with sharp or soft edges.
- Paint 3D–style handles to spin, turn, tilt, push depth and scale.
- Four finishes: matte, gloss, dull metal and polished metal. Seven lighting presets and soft shadows.
- 3D view (orbit), Make 2D, and export as .glb.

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
- The native `.sxp` format keeps layers and 3D scenes.
- Opens PNG, JPEG, WebP, GIF, BMP, SVG, ICO and AVIF; exports PNG, JPEG, WebP and BMP.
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
  ui/            panels, dialogs, menus and the component kit
DESIGN.md        the design system and the reasoning behind it
MCP.md           MCP setup and tool reference
```

## Security

The AI bridge only listens on `127.0.0.1`. It needs a random token stored in `~/.sxpaint/bridge.json`, and it refuses any connection that sends a browser `Origin` header, so websites can't reach your canvas.
