# sxpaint design plan

Written with Anthropic's `frontend-design` skill (`.claude/skills/frontend-design`).

## Brief

- **Subject:** a desktop paint studio. It has 2D raster layers and 3D scene layers, and any AI can draw on the canvas through MCP.
- **Audience:** people who want the immediacy of classic Paint with Paint 3D's depth, and developers who type "draw a lighthouse at dusk" in a terminal.
- **Primary job:** making marks. The artwork is the hero, so the chrome has to recede.

## Tokens

### Color

| Name | Dark | Light | Role |
| --- | --- | --- | --- |
| Ground | `#2E2E2E` | `#CBCBCB` | Workspace around the canvas. A true neutral grey, so the eye doesn't bias hue. Painters and photo editors judge color against neutral grey. |
| Panel | `#242424` | `#F3F3F3` | Docked chrome. |
| Raised | `#323232` | `#FFFFFF` | Inputs, hovered controls. |
| Ink | `#ECECEC` | `#1A1A1A` | Text and icons. |
| Live pigment | current primary color | current primary color | Accent for the active tool, slider fills and focus rings. The interface borrows the paint you're holding. |
| Ultramarine | `#8E97FF` | `#3F4DF0` | Reserved for the AI collaborator: its cursor, its link status, and its history entries. |

### Type

- **Instrument Sans (variable):** all UI text. Base size 12.5px, and readouts use tabular numerals.
- **Bricolage Grotesque (variable):** the wordmark plus the headings of dialogs and the start screen. Set heavy and tight; this is where the app's personality lives.
- **Scale:** 11 / 12.5 / 14 / 18 / 28 / 44.

### Layout

```
┌ wordmark  File Edit Image Layers Adjust Effects View 3D Help        doc name   ─ □ ✕ ┐
├ options bar: what the current tool needs, nothing else ────────────────────────────────┤
│ rail │                                                              │ Color           │
│ tool │                     neutral ground                           │ (live pigment)  │
│ tool │                ┌────────────────────┐                        ├─────────────────┤
│ tool │                │  canvas (the only  │                        │ Layers │History │
│  …   │                │  thing with depth) │                        │                 │
│      │                └────────────────────┘                        │ 3D (on 3D layer)│
├──────┴──────────────────────────────────────────────────────────────┴─────────────────┤
│ size │ cursor │ selection │ zoom ─●─ │                                     AI link      │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

Text is left-aligned throughout. Panels are docked flush and separated by hairlines rather than floating cards.

## Principles

1. **The artwork is the only thing with depth.** The chrome is flat and neutral, and the canvas is the one surface with a shadow.
2. **The interface borrows your paint.** The active tool, slider fills and focus rings take the current primary color, with a contrast guard for colors near the panel tone.
3. **The AI is a visible collaborator.** It has its own cursor, its own color and its own tag in history, so it's never unclear who drew what.
4. **The keyboard reaches everything.** Every tool shows its shortcut, and every dialog is navigable without a mouse.

## Motion (the animation timeline)

Modeled on Figma Motion: a timeline docked across the bottom with one row per layer, keyed properties and loops beneath it, and the easing handle on the line between two keyframes.

- **The playhead and selected keyframes use the live pigment.** "Now" is drawn in the paint you're holding, which is the same rule as the active tool and slider fills. Everything else on the timeline stays neutral grey, so the canvas remains the only thing with color.
- **The timecode is the panel's one display moment.** It's set in Bricolage at 18px with tabular figures. The labels around it stay in Instrument Sans.
- **Red appears only on Auto-key.** Recording is the one place a warning color belongs: while Auto-key is on, every change becomes a keyframe.
- **Diamonds have three states.** A filled diamond means a keyframe at the playhead, an outline with a dot means the property is animated, and a plain outline means the property is not animated.
- **Loops are bands, not keyframes.** A loop spans the whole timeline and shows one wave per cycle, because its cycles are whole numbers and it ends where it began.
- **The Motion panel leads the dock while the timeline is open**, since it's the panel in use. The color picker moves below it.

## Review against the brief: what changed

- **Accent.** The first draft used a fixed brand blue. That's the default for any dark-grey creative app, so the accent now comes from the live pigment. Blue-violet survives only as the AI's color, where it means something.
- **Panels.** The first draft drew panels as rounded floating cards with soft shadows (the SaaS-card kit). They're now docked and flush, so the canvas keeps the only shadow.
- **Status bar.** The first draft joined values with middle dots. It now uses discrete cells, because each value is a separate readout.
- **Panel headers.** These were tracked-out all caps. They're now sentence case at 12.5px semibold.
