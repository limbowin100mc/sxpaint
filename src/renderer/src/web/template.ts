// The files of an exported web sidebar: one stylesheet, one script, the nav
// markup and a preview page. Everything is plain HTML, CSS and JavaScript with
// no dependencies, so it drops into any site.
//
// The look is a thick slab with keycap items. Icons are sprite sheets rendered
// from the layers (see sidebar.ts); the script flips through their frames.
// A link can own a panel: a thinner tray that swings out from under the slab.

/** One link inside a panel. */
export interface BarLink {
  label: string
  href: string
  /** A second, quieter line under the label. */
  note?: string
}

/** What slides out beside the bar when its link is pressed. */
export interface BarPanel {
  title: string
  links: BarLink[]
}

export interface BarItem {
  /** Unique within the bar; names the panel's element. */
  id: string
  label: string
  href: string
  /** Sprite sheet path relative to the page, e.g. "icons/home.webp". */
  sheet: string
  frames: number
  cols: number
  rows: number
  /** Playback speed; 0 for a still icon. */
  fps: number
  /** The color the icon is mostly made of, "#rrggbb": its link lights up in it. */
  tint: string
  /** Pressing the link opens this instead of following `href`. */
  panel?: BarPanel
}

/** One icon of the row of social links that goes in the site's footer. */
export type BarSocial = Omit<BarItem, 'panel'>

export interface BarConfig {
  /** Shown at the top of the bar; empty leaves the brand row out. */
  title: string
  /** Any CSS color. */
  accent: string
  side: 'left' | 'right'
  items: BarItem[]
  /** Empty when the export has no social icons. */
  socials: BarSocial[]
  /** Index of the item marked as the current page. */
  active: number
  /** Pixel size of one sprite frame, for the notes on the preview page. */
  iconPx: number
}

const text = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const attr = (s: string): string => text(s).replace(/"/g, '&quot;')

const CSS = String.raw`/* Sidebar exported from sxpaint.

   Use: link this file, paste the <nav class="sxbar"> markup, then load sidebar.js.
   Theme: follows the visitor's system setting. To force one, put
   data-theme="dark" or data-theme="light" (or a "dark" / "light" class) on
   <html> or any parent of the bar. */

.sxbar,
.sxsocial {
  /* Change these to restyle the bar and the social icons. */
  --sx-accent: __ACCENT__;
  --sx-font: inherit;
  /* "paused" stops the slow float of the current page's icon. */
  --sx-idle: running;

  color-scheme: light dark;
  --sx-slab: light-dark(#f3f4f9, #171925);
  --sx-slab-lit: light-dark(#ffffff, #25283c);
  --sx-slab-side: light-dark(#bfc5d6, #05060a);
  --sx-key: light-dark(#ffffff, #33374f);
  --sx-key-side: light-dark(#bcc2d2, #0c0d16);
  --sx-key-hover: light-dark(rgb(22 24 44 / 0.06), rgb(255 255 255 / 0.07));
  --sx-rim: light-dark(rgb(255 255 255 / 0.95), rgb(255 255 255 / 0.12));
  --sx-sheen: light-dark(rgb(255 255 255 / 0.85), rgb(255 255 255 / 0.08));
  --sx-ink: light-dark(#14151f, #f3f4fa);
  --sx-ink-soft: light-dark(#5d637a, #9fa5bd);
  --sx-cast: light-dark(rgb(38 44 78 / 0.26), rgb(0 0 0 / 0.6));
  --sx-icon-cast: light-dark(rgb(28 32 58 / 0.32), rgb(0 0 0 / 0.62));
  /* The panel is a second, lower piece: a shade deeper than the slab. */
  --sx-tray: light-dark(#e3e6ef, #10121b);
  --sx-tray-lit: light-dark(#f2f4f9, #1c1f30);
  --sx-tray-side: light-dark(#abb2c5, #030408);
  --sx-under: light-dark(rgb(38 44 78 / 0.2), rgb(0 0 0 / 0.55));
  /* Every link and social icon lights up in its own icon's color. The markup
     sets --sx-tint on each one; this is what the rest fall back to. */
  --sx-tint: var(--sx-accent);
}

.sxbar__key,
.sxsocial__link {
  --sx-pad: light-dark(color-mix(in srgb, var(--sx-tint) 14%, transparent), color-mix(in srgb, var(--sx-tint) 24%, transparent));
  --sx-pad-rim: light-dark(color-mix(in srgb, var(--sx-tint) 36%, transparent), color-mix(in srgb, var(--sx-tint) 55%, transparent));
  --sx-glow: light-dark(color-mix(in srgb, var(--sx-tint) 46%, transparent), color-mix(in srgb, var(--sx-tint) 62%, transparent));
}

.sxbar {
  --sx-width: 272px;
  --sx-icon: 56px;
  --sx-rail: calc(var(--sx-icon) + 60px);
  --sx-panel: 288px;
  /* 1 on the left of the page, -1 on the right: mirrors the panel's swing. */
  --sx-dir: 1;

  position: sticky;
  top: 0;
  z-index: 30;
  flex: none;
  box-sizing: border-box;
  width: var(--sx-width);
  height: 100vh;
  height: 100dvh;
  font-family: var(--sx-font);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.2;
  color: var(--sx-ink);
  transition: width 0.42s cubic-bezier(0.3, 1.25, 0.4, 1);
  -webkit-tap-highlight-color: transparent;
}

.sxbar[data-side='right'] {
  --sx-dir: -1;
}

/* The slab scrolls in here when the window is short. The panel sits outside
   it, so it is free to reach over the page. */
.sxbar__scroll {
  position: relative;
  z-index: 1;
  height: 100%;
  padding: 12px 16px 36px 12px;
  overflow: hidden auto;
  scrollbar-width: none;
  perspective: 1200px;
}

.sxbar[data-side='right'] .sxbar__scroll {
  padding: 12px 12px 36px 16px;
}

[data-theme='dark'] :is(.sxbar, .sxsocial),
.dark :is(.sxbar, .sxsocial),
:is(.sxbar, .sxsocial)[data-theme='dark'] {
  color-scheme: dark;
}

[data-theme='light'] :is(.sxbar, .sxsocial),
.light :is(.sxbar, .sxsocial),
:is(.sxbar, .sxsocial)[data-theme='light'] {
  color-scheme: light;
}

.sxbar__scroll::-webkit-scrollbar,
.sxbar__panel::-webkit-scrollbar {
  display: none;
}

.sxbar *,
.sxbar *::before,
.sxbar *::after {
  box-sizing: border-box;
}

/* ── The slab ─────────────────────────────────────────────────────────── */

.sxbar__slab {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 100%;
  padding: 12px 10px;
  border-radius: 28px;
  background: linear-gradient(172deg, var(--sx-slab-lit), var(--sx-slab) 34%);
  /* The third shadow is the slab's thickness: a solid copy pushed back. */
  box-shadow:
    inset 0 1.5px 0 var(--sx-rim),
    inset 0 -1px 0 rgb(0 0 0 / 0.06),
    var(--sx-ex, 0px) var(--sx-ey, 9px) 0 0 var(--sx-slab-side),
    var(--sx-ex, 0px) calc(var(--sx-ey, 9px) + 12px) 20px -10px var(--sx-cast);
  transform-style: preserve-3d;
  transform: rotateX(var(--sx-rx, 0deg)) rotateY(var(--sx-ry, 0deg));
  transition:
    transform 0.7s cubic-bezier(0.2, 0.9, 0.25, 1),
    box-shadow 0.7s cubic-bezier(0.2, 0.9, 0.25, 1);
}

.sxbar.is-tilting .sxbar__slab {
  transition-duration: 0.12s;
  transition-timing-function: linear;
}

/* A soft highlight that follows the pointer across the slab, under the keys. */
.sxbar__slab::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: radial-gradient(240px circle at var(--sx-mx, 50%) var(--sx-my, 0%), var(--sx-sheen), transparent 70%);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.4s;
}

.sxbar.is-tilting .sxbar__slab::before {
  opacity: 1;
}

/* ── Brand ────────────────────────────────────────────────────────────── */

.sxbar__brand {
  display: flex;
  align-items: center;
  gap: 12px;
  height: 52px;
  margin-bottom: 10px;
  /* The ball lines up with the column of icons below it. */
  padding: 0 8px 0 calc(6px + (var(--sx-icon) - 32px) / 2);
  color: inherit;
  font-size: 17px;
  font-weight: 750;
  letter-spacing: -0.01em;
  text-decoration: none;
  transform-style: preserve-3d;
  transform: translateZ(4px);
}

.sxbar__orb {
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: radial-gradient(
    circle at 34% 28%,
    #fff 0 5%,
    color-mix(in srgb, var(--sx-accent) 50%, #fff) 17%,
    var(--sx-accent) 54%,
    color-mix(in srgb, var(--sx-accent) 60%, #000) 100%
  );
  box-shadow:
    0 5px 7px -2px var(--sx-icon-cast),
    inset 0 -3px 5px rgb(0 0 0 / 0.2);
  transform: translateZ(14px);
}

.sxbar__name,
.sxbar__label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  transition: opacity 0.2s;
}

/* ── Keys ─────────────────────────────────────────────────────────────── */

.sxbar__keys {
  display: flex;
  flex-direction: column;
  gap: 10px;
  position: relative;
  margin: 0;
  padding: 4px 0 0;
  list-style: none;
  transform-style: preserve-3d;
}

/* One soft highlight for the whole list. The script slides it under whichever
   link the pointer is on, and it takes that link's color on the way. */
.sxbar__glide {
  position: absolute;
  top: 0;
  right: 0;
  left: 0;
  height: calc(var(--sx-icon) + 12px);
  border-radius: 20px;
  background: light-dark(color-mix(in srgb, var(--sx-tint) 9%, transparent), color-mix(in srgb, var(--sx-tint) 15%, transparent));
  opacity: 0;
  pointer-events: none;
  transform: translate3d(0, var(--sx-glide, 0px), 1px);
  transition:
    opacity 0.2s,
    background-color 0.35s;
}

.sxbar__glide.is-on {
  opacity: 1;
  transition:
    transform 0.42s cubic-bezier(0.3, 1.3, 0.4, 1),
    opacity 0.2s,
    background-color 0.35s;
}

.sxbar__row {
  transform-style: preserve-3d;
}

.sxbar__key {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  height: calc(var(--sx-icon) + 12px);
  padding: 0 14px 0 6px;
  border-radius: 20px;
  color: var(--sx-ink-soft);
  text-decoration: none;
  cursor: pointer;
  user-select: none;
  transform-style: preserve-3d;
  /* Everything that can be pressed floats a little above the slab. Left in the
     slab's own plane, a leaning slab can come out in front and take the click. */
  transform: translateZ(4px);
  transition:
    transform 0.22s cubic-bezier(0.3, 1.5, 0.5, 1),
    background-color 0.22s,
    box-shadow 0.22s,
    color 0.22s;
}

.sxbar__key:hover,
.sxbar__key:focus-visible {
  color: var(--sx-ink);
}

/* Without the script there is no gliding highlight, so each link shows its own. */
.sxbar:not(.is-live) .sxbar__key:hover {
  background: var(--sx-key-hover);
}

/* The current page: a pad washed in the color of its icon, glowing a little. */
.sxbar__key[aria-current] {
  background: var(--sx-pad);
  color: var(--sx-ink);
  box-shadow:
    inset 0 0 0 1.5px var(--sx-pad-rim),
    0 12px 22px -14px var(--sx-glow);
  transform: translateZ(10px);
}

.sxbar__key:active {
  transform: translateZ(2px) scale(0.975);
  transition-duration: 0.06s;
}

/* A key whose panel is out keeps its color until the panel goes back. */
.sxbar__key[aria-expanded='true'] {
  background: var(--sx-pad);
  color: var(--sx-ink);
  box-shadow: inset 0 0 0 1.5px var(--sx-pad-rim);
}

.sxbar__key:focus-visible,
.sxbar__tool:focus-visible,
.sxbar__brand:focus-visible,
.sxbar__link:focus-visible {
  outline: 3px solid var(--sx-accent);
  outline-offset: 3px;
}

/* Arrow on a key that opens a panel. It turns round while the panel is out. */
.sxbar__more {
  flex: none;
  width: 18px;
  height: 18px;
  margin-right: -4px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.4;
  stroke-linecap: round;
  stroke-linejoin: round;
  opacity: 0.55;
  transform: scaleX(var(--sx-dir));
  transition:
    transform 0.45s cubic-bezier(0.3, 1.6, 0.5, 1),
    opacity 0.2s;
}

.sxbar__key:hover .sxbar__more,
.sxbar__key[aria-expanded='true'] .sxbar__more {
  opacity: 1;
}

.sxbar__key[aria-expanded='true'] .sxbar__more {
  transform: scaleX(var(--sx-dir)) rotate(180deg);
}

/* ── Icons: one frame of a sprite sheet at a time ─────────────────────── */

.sxbar__icon,
.sxsocial__icon {
  flex: none;
  background-repeat: no-repeat;
  background-position: 0 0;
  background-size: calc(var(--sx-cols, 1) * 100%) calc(var(--sx-rows, 1) * 100%);
}

.sxbar__icon {
  width: var(--sx-icon);
  height: var(--sx-icon);
  filter: drop-shadow(0 4px 4px var(--sx-icon-cast));
  transform: translateZ(16px);
  transition:
    transform 0.4s cubic-bezier(0.3, 1.7, 0.45, 1),
    filter 0.4s;
}

/* Pointed at, an icon comes up off the bar and its shadow takes its color. */
.sxbar__key:hover .sxbar__icon,
.sxbar__key:focus-visible .sxbar__icon {
  filter: drop-shadow(0 10px 8px var(--sx-glow));
  transform: translateZ(44px) translateY(-3px) scale(1.16);
}

.sxbar__key:active .sxbar__icon {
  transform: translateZ(8px) scale(0.94);
  transition-duration: 0.08s;
}

/* The current page's icon floats, slowly, so the bar is never quite still. */
.sxbar__key[aria-current] .sxbar__icon {
  animation: sxbar-float 3.6s ease-in-out infinite;
  animation-play-state: var(--sx-idle);
}

@keyframes sxbar-float {
  50% {
    translate: 0 -3px;
  }
}

/* Still icons get a little shake instead of a turn. */
.sxbar__key:hover .sxbar__icon[data-frames='1'] {
  animation: sxbar-wiggle 0.6s ease-in-out;
}

@keyframes sxbar-wiggle {
  25% {
    rotate: -11deg;
  }
  55% {
    rotate: 8deg;
  }
  80% {
    rotate: -4deg;
  }
}

/* ── Buttons at the foot ──────────────────────────────────────────────── */

.sxbar__tools {
  display: flex;
  gap: 10px;
  margin-top: auto;
  padding: 18px 8px 6px;
  transform-style: preserve-3d;
}

.sxbar__tool {
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border: 0;
  border-radius: 14px;
  background: var(--sx-key);
  color: var(--sx-ink-soft);
  cursor: pointer;
  box-shadow:
    inset 0 1px 0 var(--sx-rim),
    0 4px 0 0 var(--sx-key-side),
    0 9px 10px -6px var(--sx-cast);
  transform: translateZ(6px);
  transition:
    transform 0.12s,
    box-shadow 0.12s,
    color 0.2s;
}

.sxbar__tool:hover {
  color: var(--sx-ink);
}

.sxbar__tool:active {
  box-shadow:
    inset 0 1px 0 var(--sx-rim),
    0 1px 0 0 var(--sx-key-side);
  transform: translateZ(2px) translateY(3px);
}

.sxbar__tool svg {
  grid-area: 1 / 1;
  width: 20px;
  height: 20px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.2;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition:
    transform 0.35s cubic-bezier(0.3, 1.5, 0.5, 1),
    stroke 0.3s;
}

/* The theme button shows where it will take you: a moon by day, a sun by night. */
.sxbar__tool .sxbar__moon {
  stroke: light-dark(currentColor, transparent);
}

.sxbar__tool .sxbar__sun {
  stroke: light-dark(transparent, currentColor);
}

/* Pressed: the one sets as the other rises. */
.sxbar__tool.is-turning svg {
  animation: sxbar-dial 0.6s cubic-bezier(0.3, 1.5, 0.5, 1);
}

@keyframes sxbar-dial {
  from {
    rotate: -140deg;
    scale: 0.4;
  }
}

/* The new theme spreads out from the button (sidebar.js draws the circle). */
:root.sxbar-theming::view-transition-old(root),
:root.sxbar-theming::view-transition-new(root) {
  animation: none;
  mix-blend-mode: normal;
}

.sxbar[data-side='right'] [data-sxbar-collapse] svg,
.sxbar.is-collapsed [data-sxbar-collapse] svg {
  transform: rotate(180deg);
}

.sxbar[data-side='right'].is-collapsed [data-sxbar-collapse] svg {
  transform: none;
}

/* ── Collapsed to a rail of icons ─────────────────────────────────────── */

.sxbar.is-collapsed {
  width: var(--sx-rail);
}

.sxbar.is-collapsed .sxbar__label,
.sxbar.is-collapsed .sxbar__name {
  opacity: 0;
}

.sxbar.is-collapsed .sxbar__more {
  display: none;
}

.sxbar.is-collapsed .sxbar__tools {
  flex-direction: column;
  align-items: center;
  padding-inline: 0;
}

/* Small screens always get the rail (the script adds the rest). */
@media (max-width: 760px) {
  .sxbar {
    width: var(--sx-rail);
  }

  .sxbar__label,
  .sxbar__name {
    opacity: 0;
  }

  .sxbar__more,
  [data-sxbar-collapse] {
    display: none;
  }
}

/* ── The panel: a tray that swings out from under the slab ────────────── */

/* The window the tray comes through. Its inner edge sits 20px under the slab,
   so the tray is cut off there and seems to slide out from beneath it. */
.sxbar__drawer {
  /* Never wider than the page has room for, scrollbar included. */
  --sx-panel-fit: min(var(--sx-panel), 100vw - var(--sx-rail) - 40px);
  position: absolute;
  top: 0;
  bottom: 0;
  left: calc(100% - 36px);
  width: calc(var(--sx-panel-fit) + 48px);
  overflow: hidden;
  perspective: 1100px;
  perspective-origin: 0% 42%;
  pointer-events: none;
}

.sxbar[data-side='right'] .sxbar__drawer {
  left: auto;
  right: calc(100% - 36px);
  perspective-origin: 100% 42%;
}

/* As tall as what it holds. The script lowers it (--sx-drop) until it is level
   with the key that opened it. */
.sxbar__tray {
  position: absolute;
  top: 22px;
  left: 0;
  display: flex;
  flex-direction: column;
  width: calc(var(--sx-panel-fit) + 20px);
  max-height: calc(100% - 68px);
  padding: 14px 12px 14px 32px;
  overflow: hidden;
  border-radius: 26px;
  translate: 0 var(--sx-drop, 0px);
  background: linear-gradient(172deg, var(--sx-tray-lit), var(--sx-tray) 34%);
  box-shadow:
    inset 0 1.5px 0 var(--sx-rim),
    inset 0 -1px 0 rgb(0 0 0 / 0.06),
    0 6px 0 0 var(--sx-tray-side),
    0 20px 26px -14px var(--sx-cast);
  pointer-events: auto;
  /* Put away: swung back on its inner edge and pushed in under the slab. */
  transform-origin: calc(50% - var(--sx-dir) * 50%) 50%;
  transform: translateX(calc(var(--sx-dir) * -102%)) rotateY(calc(var(--sx-dir) * 48deg));
  opacity: 0;
  visibility: hidden;
  transition:
    transform 0.3s cubic-bezier(0.55, 0, 0.85, 0.4),
    opacity 0.12s 0.18s,
    visibility 0s 0.3s;
}

.sxbar[data-side='right'] .sxbar__tray {
  left: auto;
  right: 0;
  padding: 14px 32px 14px 12px;
}

/* Out. From here on it also glides from key to key and grows to fit. */
.sxbar.has-panel .sxbar__tray {
  transform: none;
  opacity: 1;
  visibility: visible;
  transition:
    transform 0.62s cubic-bezier(0.2, 1.35, 0.35, 1),
    opacity 0.16s,
    visibility 0s,
    translate 0.5s cubic-bezier(0.3, 1.25, 0.4, 1),
    height 0.42s cubic-bezier(0.3, 1.2, 0.4, 1);
}

/* The shadow the slab drops on the tray beneath it. */
.sxbar__tray::before {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 20px;
  width: 30px;
  background: linear-gradient(90deg, var(--sx-under), transparent);
  pointer-events: none;
}

.sxbar[data-side='right'] .sxbar__tray::before {
  left: auto;
  right: 20px;
  background: linear-gradient(270deg, var(--sx-under), transparent);
}

/* Going from one panel to another, the tray gives a small knock. */
.sxbar__tray.is-knocked {
  animation: sxbar-knock 0.5s cubic-bezier(0.3, 1.4, 0.5, 1);
}

@keyframes sxbar-knock {
  30% {
    transform: rotateY(calc(var(--sx-dir) * 9deg)) scale(0.985);
  }
}

.sxbar__panel {
  position: relative;
  display: flex;
  flex: 0 1 auto;
  flex-direction: column;
  min-height: 0;
  padding: 0 2px 8px;
  overflow: hidden auto;
  scrollbar-width: none;
}

.sxbar__panel[hidden] {
  display: none;
}

.sxbar__panel-title {
  display: flex;
  flex: none;
  align-items: center;
  height: 40px;
  margin: 0 0 12px;
  padding: 0 48px 0 10px;
  color: var(--sx-ink);
  font-size: 20px;
  font-weight: 750;
  letter-spacing: -0.015em;
  line-height: 1.1;
}

.sxbar[data-side='right'] .sxbar__panel-title {
  padding: 0 10px 0 48px;
}

.sxbar__links {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

/* Links in a panel are small keys: flat until touched. */
.sxbar__link {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 3px;
  min-height: 46px;
  padding: 8px 34px 8px 12px;
  border-radius: 15px;
  color: var(--sx-ink-soft);
  text-decoration: none;
  cursor: pointer;
  user-select: none;
  transition:
    transform 0.22s cubic-bezier(0.3, 1.5, 0.5, 1),
    background-color 0.22s,
    box-shadow 0.22s,
    color 0.22s;
}

.sxbar__link:hover,
.sxbar__link[aria-current] {
  background: var(--sx-key);
  color: var(--sx-ink);
  box-shadow:
    inset 0 1px 0 var(--sx-rim),
    0 3px 0 0 var(--sx-key-side),
    0 9px 10px -7px var(--sx-cast);
  transform: translateY(-2px);
}

.sxbar__link:active {
  box-shadow:
    inset 0 1px 0 var(--sx-rim),
    0 0 0 0 var(--sx-key-side);
  transform: translateY(1px);
  transition-duration: 0.06s;
}

.sxbar__link small {
  color: var(--sx-ink-soft);
  font-size: 12.5px;
  font-weight: 500;
}

.sxbar__link::after {
  content: '';
  position: absolute;
  top: 50%;
  right: 13px;
  width: 8px;
  height: 8px;
  margin-top: -4px;
  border-radius: 50%;
  background: var(--sx-accent);
  box-shadow:
    0 0 0 3px color-mix(in srgb, var(--sx-accent) 22%, transparent),
    0 0 10px color-mix(in srgb, var(--sx-accent) 70%, transparent);
  opacity: 0;
  transform: scale(0.3);
  transition:
    opacity 0.25s,
    transform 0.35s cubic-bezier(0.3, 1.8, 0.5, 1);
}

.sxbar__link[aria-current]::after {
  opacity: 1;
  transform: scale(1);
}

.sxbar__close {
  position: absolute;
  top: 14px;
  right: 12px;
  z-index: 1;
  width: 36px;
  height: 36px;
  border-radius: 13px;
}

.sxbar[data-side='right'] .sxbar__close {
  right: auto;
  left: 12px;
}

.sxbar__close svg {
  width: 18px;
  height: 18px;
}

.sxbar__close:hover svg {
  transform: rotate(90deg);
}

/* A panel's title and links follow the tray out, one after another. */
.sxbar__panel.is-in > .sxbar__panel-title,
.sxbar__panel.is-in > .sxbar__links > li,
.sxbar__panel.is-in > :not(.sxbar__panel-title, .sxbar__links) {
  animation: sxbar-follow 0.5s cubic-bezier(0.25, 1.4, 0.4, 1) both;
  animation-delay: calc(var(--sx-i, 0) * 45ms + var(--sx-wait, 150ms));
}

@keyframes sxbar-follow {
  from {
    opacity: 0;
    transform: translate3d(calc(var(--sx-dir) * -22px), 0, 0);
  }
}

/* Label shown beside a key while the bar is a rail. */
.sxbar-tip {
  position: fixed;
  z-index: 1000;
  padding: 7px 11px;
  border-radius: 11px;
  background: #14151d;
  color: #fff;
  font: 600 13px/1.2 system-ui, sans-serif;
  white-space: nowrap;
  box-shadow:
    0 3px 0 #000,
    0 10px 18px -6px rgb(0 0 0 / 0.45);
  opacity: 0;
  pointer-events: none;
  translate: 0 -50%;
  scale: 0.9;
  transition:
    opacity 0.14s,
    scale 0.2s cubic-bezier(0.3, 1.6, 0.5, 1);
}

.sxbar-tip.is-on {
  opacity: 1;
  scale: 1;
}

/* ── Social icons, for the footer of the site ─────────────────────────── */

.sxsocial {
  /* Size of the icons. */
  --sx-social: 66px;

  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
  font-family: var(--sx-font);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.2;
  -webkit-tap-highlight-color: transparent;
}

.sxsocial *,
.sxsocial *::before {
  box-sizing: border-box;
}

.sxsocial__link {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 9px;
  min-width: calc(var(--sx-social) + 26px);
  padding: 13px 8px 11px;
  border-radius: 24px;
  color: var(--sx-ink-soft);
  text-decoration: none;
  transition: color 0.2s;
}

/* The pad behind an icon. Pointed at, it swells out in that network's color. */
.sxsocial__link::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: var(--sx-pad);
  box-shadow: inset 0 0 0 1.5px var(--sx-pad-rim);
  opacity: 0;
  scale: 0.7;
  transition:
    opacity 0.22s,
    scale 0.45s cubic-bezier(0.3, 1.5, 0.5, 1);
}

.sxsocial__link:hover,
.sxsocial__link:focus-visible {
  color: var(--sx-ink);
}

.sxsocial__link:hover::before,
.sxsocial__link:focus-visible::before {
  opacity: 1;
  scale: 1;
}

.sxsocial__link:focus-visible {
  outline: 3px solid var(--sx-accent);
  outline-offset: 3px;
}

.sxsocial__icon {
  position: relative;
  width: var(--sx-social);
  height: var(--sx-social);
  filter: drop-shadow(0 5px 5px var(--sx-icon-cast));
  transition:
    transform 0.45s cubic-bezier(0.3, 1.7, 0.45, 1),
    filter 0.4s;
}

.sxsocial__link:hover .sxsocial__icon,
.sxsocial__link:focus-visible .sxsocial__icon {
  filter: drop-shadow(0 16px 12px var(--sx-glow));
  transform: translateY(-7px) scale(1.14);
}

.sxsocial__link:active .sxsocial__icon {
  transform: translateY(-1px) scale(0.95);
  transition-duration: 0.08s;
}

.sxsocial__name {
  position: relative;
}

/* Scrolled into view, the icons pop up one after another (the script adds these). */
.sxsocial.is-waiting .sxsocial__item {
  opacity: 0;
}

.sxsocial.is-in .sxsocial__item {
  animation: sxsocial-pop 0.7s cubic-bezier(0.25, 1.5, 0.4, 1) both;
  animation-delay: calc(var(--sx-i, 0) * 90ms);
}

@keyframes sxsocial-pop {
  from {
    opacity: 0;
    transform: translateY(22px) scale(0.5);
  }
}

/* ── Motion ───────────────────────────────────────────────────────────── */

/* Once, when the page loads: the keys drop into place one after another. */
.sxbar--in .sxbar__row {
  animation: sxbar-drop 0.62s cubic-bezier(0.25, 1.4, 0.4, 1) both;
  animation-delay: calc(var(--sx-i, 0) * 55ms + 80ms);
}

@keyframes sxbar-drop {
  from {
    opacity: 0;
    transform: translate3d(0, -18px, 90px) rotateX(-28deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .sxbar,
  .sxbar *,
  .sxbar *::before,
  .sxbar *::after,
  .sxsocial *,
  .sxsocial *::before {
    animation: none !important;
    transition-duration: 0.01s !important;
  }
}
`

const JS = String.raw`/* Behaviour for the sidebar exported from sxpaint. No dependencies.
   It plays the icon animations, tilts the slab toward the pointer, marks the
   current page, swings the panels out, and runs the collapse and theme
   buttons. Without this script the bar still works as a plain list of links. */
(function () {
  'use strict'

  var calm = window.matchMedia('(prefers-reduced-motion: reduce)')
  var small = window.matchMedia('(max-width: 760px)')
  var root = document.documentElement

  function list(nodes) {
    return Array.prototype.slice.call(nodes)
  }

  var store = {
    get: function (key) {
      try {
        return window.localStorage.getItem(key)
      } catch (e) {
        return null
      }
    },
    set: function (key, value) {
      try {
        window.localStorage.setItem(key, value)
      } catch (e) {
        /* private mode: the choice just isn't remembered */
      }
    }
  }

  // ── Sprite player ──────────────────────────────────────────────────────
  // Each icon is a grid of frames in one image. "at" is the frame position.

  var playing = []
  var raf = 0
  var last = 0

  function sprite(el) {
    var n = parseInt(el.getAttribute('data-frames'), 10) || 1
    var style = window.getComputedStyle(el)
    var cols = parseInt(style.getPropertyValue('--sx-cols'), 10) || 1
    var rows = parseInt(style.getPropertyValue('--sx-rows'), 10) || 1
    return { el: el, n: n, cols: cols, rows: rows, fps: parseFloat(el.getAttribute('data-fps')) || 24, at: 0, dir: 1, hold: false, on: false }
  }

  function show(s) {
    var f = Math.floor(s.at) % s.n
    var col = f % s.cols
    var row = Math.floor(f / s.cols)
    var x = s.cols > 1 ? (col / (s.cols - 1)) * 100 : 0
    var y = s.rows > 1 ? (row / (s.rows - 1)) * 100 : 0
    s.el.style.backgroundPosition = x + '% ' + y + '%'
  }

  function tick(now) {
    var dt = Math.min(0.05, (now - last) / 1000)
    last = now
    for (var i = playing.length - 1; i >= 0; i--) {
      var s = playing[i]
      s.at += s.dir * s.fps * dt
      if (s.hold) {
        s.at = ((s.at % s.n) + s.n) % s.n
      } else if (s.at >= s.n || s.at <= 0) {
        // Back at the resting frame.
        s.at = 0
        s.on = false
        playing.splice(i, 1)
      }
      show(s)
    }
    raf = playing.length ? window.requestAnimationFrame(tick) : 0
  }

  function run(s) {
    if (s.on) return
    s.on = true
    playing.push(s)
    if (!raf) {
      last = window.performance.now()
      raf = window.requestAnimationFrame(tick)
    }
  }

  /** Loops while the pointer or focus stays on the key. */
  function start(s) {
    if (s.n < 2 || calm.matches) return
    s.hold = true
    s.dir = 1
    run(s)
  }

  /** Lets go: the icon returns to rest the short way round. */
  function release(s) {
    if (!s.on) return
    s.hold = false
    s.dir = s.at < s.n / 2 ? -1 : 1
  }

  /** One full turn, for taps and clicks. */
  function once(s) {
    if (s.n < 2 || calm.matches) return
    s.hold = false
    s.dir = 1
    if (!s.on) s.at = 0.01
    run(s)
  }

  // ── Theme switch ───────────────────────────────────────────────────────
  // The new theme spreads over the page in a circle from the button. Browsers
  // without view transitions, and visitors who asked for less motion, get a
  // plain switch. So does a button marked data-sxbar-theme="instant".

  function spread(button, apply) {
    if (calm.matches) {
      apply()
      return
    }
    button.classList.remove('is-turning')
    void button.offsetWidth
    button.classList.add('is-turning')
    if (!document.startViewTransition || button.getAttribute('data-sxbar-theme') === 'instant') {
      apply()
      return
    }
    var r = button.getBoundingClientRect()
    var x = r.left + r.width / 2
    var y = r.top + r.height / 2
    var reach = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y))
    var done = function () {
      root.classList.remove('sxbar-theming')
    }
    root.classList.add('sxbar-theming')
    var change = document.startViewTransition(apply)
    change.ready
      .then(function () {
        root.animate(
          { clipPath: ['circle(0px at ' + x + 'px ' + y + 'px)', 'circle(' + reach + 'px at ' + x + 'px ' + y + 'px)'] },
          { duration: 650, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', pseudoElement: '::view-transition-new(root)' }
        )
      })
      .catch(done)
    change.finished.then(done, done)
  }

  // ── One bar ────────────────────────────────────────────────────────────

  var tip = null

  function showTip(bar, key) {
    if (!bar.classList.contains('is-collapsed') || bar.classList.contains('has-panel')) return
    var label = key.querySelector('.sxbar__label')
    if (!label) return
    if (!tip) {
      tip = document.createElement('div')
      tip.className = 'sxbar-tip'
      document.body.appendChild(tip)
    }
    var r = key.getBoundingClientRect()
    var onRight = r.left + r.width / 2 > window.innerWidth / 2
    tip.textContent = label.textContent
    tip.style.top = r.top + r.height / 2 + 'px'
    tip.style.left = onRight ? 'auto' : r.right + 18 + 'px'
    tip.style.right = onRight ? window.innerWidth - r.left + 18 + 'px' : 'auto'
    tip.classList.add('is-on')
  }

  function hideTip() {
    if (tip) tip.classList.remove('is-on')
  }

  function init(bar) {
    if (bar.sxbarReady) return
    bar.sxbarReady = true

    bar.classList.add('is-live')

    var slab = bar.querySelector('.sxbar__slab')
    var area = bar.querySelector('.sxbar__scroll') || bar
    var drawer = bar.querySelector('.sxbar__drawer')
    var tray = bar.querySelector('.sxbar__tray')
    var keys = list(bar.querySelectorAll('.sxbar__key'))
    var panels = list(bar.querySelectorAll('.sxbar__panel'))
    var links = list(bar.querySelectorAll('.sxbar__link'))

    // ── Panels ───────────────────────────────────────────────────────────
    // A key with aria-controls opens the panel of that id instead of leaving
    // the page. One panel is out at a time.

    var openKey = null
    var tidy = 0
    var settle = 0

    function panelOf(key) {
      var id = key.getAttribute('aria-controls')
      var panel = id ? document.getElementById(id) : null
      return panel && bar.contains(panel) ? panel : null
    }

    function keyOf(link) {
      var panel = link.closest('.sxbar__panel')
      for (var i = 0; panel && i < keys.length; i++) {
        if (panelOf(keys[i]) === panel) return keys[i]
      }
      return null
    }

    function tell(panel) {
      bar.dispatchEvent(new CustomEvent('sxbar:panel', { bubbles: true, detail: { open: !!panel, id: panel ? panel.id : null } }))
    }

    function closePanel(refocus) {
      if (!openKey) return
      var key = openKey
      openKey = null
      key.setAttribute('aria-expanded', 'false')
      bar.classList.remove('has-panel')
      if (drawer) drawer.setAttribute('inert', '')
      // Once the tray is away, empty it.
      window.clearTimeout(tidy)
      tidy = window.setTimeout(function () {
        if (openKey) return
        panels.forEach(function (p) {
          p.hidden = true
        })
      }, 320)
      if (refocus) key.focus()
      tell(null)
    }

    /** Lowers the tray until its title is level with the key, as far as the window allows. */
    function level(key) {
      if (!drawer || !tray) return
      var d = drawer.getBoundingClientRect()
      var k = key.getBoundingClientRect()
      var room = d.height - 68 - tray.offsetHeight
      var drop = k.top + k.height / 2 - d.top - 56
      tray.style.setProperty('--sx-drop', Math.round(Math.max(0, Math.min(room, drop))) + 'px')
    }

    function openPanel(key, intoPanel) {
      var panel = panelOf(key)
      if (!panel) return
      var swap = !!openKey
      var was = swap && tray ? tray.offsetHeight : 0
      if (openKey) openKey.setAttribute('aria-expanded', 'false')
      window.clearTimeout(tidy)
      window.clearTimeout(settle)
      if (tray) tray.style.height = ''
      panels.forEach(function (p) {
        p.hidden = p !== panel
        p.classList.remove('is-in')
      })
      openKey = key
      key.setAttribute('aria-expanded', 'true')
      if (drawer) drawer.removeAttribute('inert')
      hideTip()
      // While the tray is away it takes its place at once; once out, it glides there.
      level(key)
      // Reading a size makes the browser start the rows' cascade afresh.
      void panel.offsetWidth
      panel.style.setProperty('--sx-wait', swap ? '40ms' : '150ms')
      panel.classList.add('is-in')
      bar.classList.add('has-panel')
      if (swap && tray && !calm.matches) {
        // Grow or shrink to the new panel instead of jumping.
        var now = tray.offsetHeight
        if (now !== was) {
          tray.style.height = was + 'px'
          void tray.offsetHeight
          tray.style.height = now + 'px'
          settle = window.setTimeout(function () {
            tray.style.height = ''
          }, 460)
        }
        tray.classList.remove('is-knocked')
        void tray.offsetWidth
        tray.classList.add('is-knocked')
      }
      if (intoPanel) {
        var first = panel.querySelector('a[href], button, input, select, textarea, [tabindex]')
        if (first) first.focus()
      }
      tell(panel)
    }

    panels.forEach(function (panel) {
      // Number the rows, so each follows the one before it out.
      var n = 0
      list(panel.children).forEach(function (child) {
        if (child.classList.contains('sxbar__links')) {
          list(child.children).forEach(function (row) {
            row.style.setProperty('--sx-i', n++)
          })
        } else {
          child.style.setProperty('--sx-i', n++)
        }
      })
      panel.hidden = true
    })
    if (drawer) drawer.setAttribute('inert', '')

    document.addEventListener('pointerdown', function (e) {
      if (openKey && !bar.contains(e.target)) closePanel(false)
    })
    window.addEventListener('resize', function () {
      if (openKey) level(openKey)
    })
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && openKey) closePanel(bar.contains(document.activeElement))
    })
    list(bar.querySelectorAll('[data-sxbar-close]')).forEach(function (button) {
      button.addEventListener('click', function () {
        closePanel(true)
      })
    })

    // For your own buttons: bar.sxbar.open('panel-id') and bar.sxbar.close().
    bar.sxbar = {
      open: function (id) {
        for (var i = 0; i < keys.length; i++) {
          if (keys[i].getAttribute('aria-controls') === id) return openPanel(keys[i], false)
        }
      },
      close: function () {
        closePanel(false)
      }
    }

    // ── Current page ─────────────────────────────────────────────────────
    // The markup's aria-current wins; otherwise match the address. A link
    // inside a panel raises the key that owns the panel as well.

    function mark(el) {
      var key = links.indexOf(el) < 0 ? el : keyOf(el)
      keys.forEach(function (k) {
        if (k === key) k.setAttribute('aria-current', 'page')
        else k.removeAttribute('aria-current')
      })
      links.forEach(function (l) {
        if (l === el) l.setAttribute('aria-current', 'page')
        else l.removeAttribute('aria-current')
      })
    }

    function matchAddress() {
      var here = window.location.href
      var page = here.split('#')[0]
      var real = links.concat(keys).filter(function (a) {
        // A bare "#" is a placeholder, not an address.
        var href = a.getAttribute('href')
        return href && href !== '#'
      })
      var hit = null
      real.forEach(function (a) {
        if (!hit && a.href === here) hit = a
      })
      real.forEach(function (a) {
        if (!hit && !a.hash && a.href === page) hit = a
      })
      if (hit) mark(hit)
    }

    var preset = bar.querySelector('.sxbar__link[aria-current]')
    if (preset) mark(preset)
    else if (!bar.querySelector('.sxbar__key[aria-current]')) matchAddress()
    window.addEventListener('hashchange', matchAddress)

    links.forEach(function (link) {
      link.addEventListener('click', function () {
        if ((link.getAttribute('href') || '').charAt(0) === '#') mark(link)
        // On a phone the panel covers the page, so it gets out of the way.
        if (small.matches) closePanel(false)
      })
    })

    // ── Gliding highlight ────────────────────────────────────────────────
    // One highlight for the whole list: it slides to the link under the
    // pointer (or the one with focus) and takes that link's color.

    var keyList = bar.querySelector('.sxbar__keys')
    var glide = null
    var pointed = null

    function glideTo(key) {
      if (!glide) return
      glide.style.setProperty('--sx-glide', key.parentNode.offsetTop + 'px')
      glide.style.setProperty('--sx-tint', key.style.getPropertyValue('--sx-tint') || 'var(--sx-accent)')
      if (glide.classList.contains('is-on')) return
      // It appears where it is needed; only later moves are slides.
      void glide.offsetWidth
      glide.classList.add('is-on')
    }

    function glideOff() {
      if (glide) glide.classList.remove('is-on')
    }

    if (keyList) {
      glide = document.createElement('li')
      glide.className = 'sxbar__glide'
      glide.setAttribute('role', 'presentation')
      glide.setAttribute('aria-hidden', 'true')
      keyList.insertBefore(glide, keyList.firstChild)
      keyList.addEventListener('pointerleave', function () {
        pointed = null
        var focused = document.activeElement
        if (focused && focused.matches('.sxbar__key:focus-visible') && keyList.contains(focused)) glideTo(focused)
        else glideOff()
      })
    }

    keys.forEach(function (key, i) {
      key.parentNode.style.setProperty('--sx-i', i)
      var icon = key.querySelector('.sxbar__icon')
      var s = icon ? sprite(icon) : null
      key.addEventListener('pointerenter', function () {
        pointed = key
        glideTo(key)
        if (s) start(s)
        showTip(bar, key)
      })
      key.addEventListener('pointerleave', function () {
        if (s) release(s)
        hideTip()
      })
      key.addEventListener('focus', function () {
        if (key.matches(':focus-visible')) glideTo(key)
        if (s) start(s)
        showTip(bar, key)
      })
      key.addEventListener('blur', function () {
        if (pointed) glideTo(pointed)
        else glideOff()
        if (s) release(s)
        hideTip()
      })
      key.addEventListener('click', function (e) {
        if (s) once(s)
        if (panelOf(key)) {
          // With Ctrl, Shift or Alt held, it is followed as an ordinary link.
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
          e.preventDefault()
          // detail is 0 when the keyboard pressed it: focus then moves into the panel.
          if (openKey === key) closePanel(false)
          else openPanel(key, e.detail === 0)
          return
        }
        closePanel(false)
        if ((key.getAttribute('href') || '').charAt(0) === '#') mark(key)
      })
      // On arrival every icon makes one turn, top to bottom.
      if (s && !calm.matches) {
        window.setTimeout(function () {
          once(s)
        }, 420 + i * 70)
      }
    })

    // A key marked open in the markup starts with its panel out.
    keys.some(function (key) {
      if (key.getAttribute('aria-expanded') !== 'true' || !panelOf(key)) return false
      openPanel(key, false)
      return true
    })

    // The keys drop in once.
    if (!calm.matches) {
      bar.classList.add('sxbar--in')
      window.setTimeout(function () {
        bar.classList.remove('sxbar--in')
      }, 900 + keys.length * 55)
    }

    // Collapse to a rail. Small screens are always a rail.
    var collapse = bar.querySelector('[data-sxbar-collapse]')

    function setCollapsed(on) {
      bar.classList.toggle('is-collapsed', on)
      hideTip()
      if (collapse) {
        collapse.setAttribute('aria-expanded', String(!on))
        collapse.setAttribute('aria-label', on ? 'Expand sidebar' : 'Collapse sidebar')
      }
    }

    function fit() {
      var saved = store.get('sxbar:collapsed')
      setCollapsed(small.matches || (saved === null ? bar.classList.contains('is-collapsed') : saved === '1'))
    }

    var wasCollapsed = bar.classList.contains('is-collapsed')
    fit()
    if (bar.classList.contains('is-collapsed') !== wasCollapsed) {
      // Don't animate the width on load.
      bar.style.transition = 'none'
      window.requestAnimationFrame(function () {
        bar.style.transition = ''
      })
    }
    small.addEventListener('change', fit)
    if (collapse) {
      collapse.addEventListener('click', function () {
        var on = !bar.classList.contains('is-collapsed')
        store.set('sxbar:collapsed', on ? '1' : '0')
        setCollapsed(on)
      })
    }

    // Theme button: sets data-theme on <html> so the whole page can follow.
    var themeButton = bar.querySelector('[data-sxbar-theme]')
    if (themeButton) {
      var isDark = function () {
        var forced = root.getAttribute('data-theme')
        return forced ? forced === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches
      }
      var describe = function () {
        themeButton.setAttribute('aria-label', isDark() ? 'Switch to light mode' : 'Switch to dark mode')
      }
      var saved = store.get('sxbar:theme')
      if ((saved === 'dark' || saved === 'light') && !root.hasAttribute('data-theme')) root.setAttribute('data-theme', saved)
      describe()
      themeButton.addEventListener('click', function () {
        var next = isDark() ? 'light' : 'dark'
        store.set('sxbar:theme', next)
        spread(themeButton, function () {
          root.setAttribute('data-theme', next)
          describe()
          document.dispatchEvent(new CustomEvent('sxbar:theme', { detail: { theme: next } }))
        })
      })
    }

    // The slab leans toward the pointer and a highlight follows it.
    var pointer = null
    var frame = 0

    function lean() {
      frame = 0
      if (!pointer || !slab) return
      var r = area.getBoundingClientRect()
      var nx = Math.max(-1, Math.min(1, ((pointer.clientX - r.left) / r.width) * 2 - 1))
      var ny = Math.max(-1, Math.min(1, ((pointer.clientY - r.top) / r.height) * 2 - 1))
      bar.classList.add('is-tilting')
      slab.style.setProperty('--sx-ry', (-nx * 4).toFixed(2) + 'deg')
      slab.style.setProperty('--sx-rx', (ny * 1.6).toFixed(2) + 'deg')
      slab.style.setProperty('--sx-ex', (nx * 5).toFixed(1) + 'px')
      slab.style.setProperty('--sx-ey', (9 + ny * 3).toFixed(1) + 'px')
      slab.style.setProperty('--sx-mx', ((nx + 1) * 50).toFixed(1) + '%')
      slab.style.setProperty('--sx-my', ((ny + 1) * 50).toFixed(1) + '%')
    }

    area.addEventListener('pointermove', function (e) {
      if (e.pointerType !== 'mouse' || calm.matches) return
      pointer = e
      if (!frame) frame = window.requestAnimationFrame(lean)
    })

    area.addEventListener('pointerleave', function () {
      pointer = null
      if (frame) window.cancelAnimationFrame(frame)
      frame = 0
      bar.classList.remove('is-tilting')
      if (!slab) return
      ;['--sx-ry', '--sx-rx', '--sx-ex', '--sx-ey'].forEach(function (name) {
        slab.style.removeProperty(name)
      })
    })
  }

  // ── Social icons ───────────────────────────────────────────────────────
  // The row for the site's footer. Each icon turns while it is pointed at;
  // the first time the row scrolls into view, the icons pop up one by one.

  function initSocial(row) {
    if (row.sxbarReady) return
    row.sxbarReady = true
    var sprites = []
    list(row.querySelectorAll('.sxsocial__link')).forEach(function (link, i) {
      link.parentNode.style.setProperty('--sx-i', i)
      var icon = link.querySelector('.sxsocial__icon')
      var s = icon ? sprite(icon) : null
      sprites.push(s)
      if (!s) return
      link.addEventListener('pointerenter', function () {
        start(s)
      })
      link.addEventListener('pointerleave', function () {
        release(s)
      })
      link.addEventListener('focus', function () {
        start(s)
      })
      link.addEventListener('blur', function () {
        release(s)
      })
      link.addEventListener('click', function () {
        once(s)
      })
    })
    if (calm.matches || !window.IntersectionObserver) return
    row.classList.add('is-waiting')
    var seen = new window.IntersectionObserver(
      function (entries) {
        var showing = entries.some(function (entry) {
          return entry.isIntersecting
        })
        if (!showing) return
        seen.disconnect()
        row.classList.remove('is-waiting')
        row.classList.add('is-in')
        sprites.forEach(function (s, i) {
          if (!s) return
          window.setTimeout(function () {
            once(s)
          }, 280 + i * 90)
        })
        window.setTimeout(function () {
          row.classList.remove('is-in')
        }, 1300 + sprites.length * 90)
      },
      { threshold: 0.4 }
    )
    seen.observe(row)
  }

  function initAll() {
    list(document.querySelectorAll('[data-sxbar]')).forEach(init)
    list(document.querySelectorAll('[data-sxsocial]')).forEach(initSocial)
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initAll)
  else initAll()

  // For pages that add them later (React, Vue and so on): SxBar.init(nav), SxBar.social(list).
  window.SxBar = { init: init, social: initSocial }
})()
`

const ICON_COLLAPSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6 8.5 12l6 6"/></svg>'
const ICON_THEME =
  '<svg class="sxbar__moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/></svg>' +
  '<svg class="sxbar__sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.5 1.5M17.2 17.2l1.5 1.5M5.3 18.7l1.5-1.5M17.2 6.8l1.5-1.5"/></svg>'

const ICON_MORE = '<svg class="sxbar__more" viewBox="0 0 24 24" aria-hidden="true"><path d="m9.5 6 6 6-6 6"/></svg>'
const ICON_CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>'

const panelId = (item: BarItem): string => `sxbar-panel-${item.id}`

export function sidebarCss(c: BarConfig): string {
  return CSS.replace('__ACCENT__', c.accent)
}

export function sidebarJs(): string {
  return JS
}

/** The `<nav>` to paste into a page. */
export function sidebarMarkup(c: BarConfig): string {
  const title = c.title.trim()
  const brand = title
    ? `      <a class="sxbar__brand" href="/">
        <span class="sxbar__orb" aria-hidden="true"></span>
        <span class="sxbar__name">${text(title)}</span>
      </a>
`
    : ''
  const rows = c.items
    .map((item, i) => {
      const current = i === c.active ? ' aria-current="page"' : ''
      const opens = item.panel ? ` aria-controls="${panelId(item)}" aria-expanded="false"` : ''
      const more = item.panel ? `\n            ${ICON_MORE}` : ''
      return `        <li class="sxbar__row">
          <a class="sxbar__key" href="${attr(item.href)}"${current}${opens} style="--sx-tint:${item.tint}">
            <span class="sxbar__icon" style="background-image:url('${item.sheet}');--sx-cols:${item.cols};--sx-rows:${item.rows}" data-frames="${item.frames}" data-fps="${item.fps}"></span>
            <span class="sxbar__label">${text(item.label)}</span>${more}
          </a>
        </li>`
    })
    .join('\n')
  const panels = c.items
    .filter((item) => item.panel)
    .map((item) => {
      const id = panelId(item)
      const links = item
        .panel!.links.map((l) => {
          const note = l.note ? `<small>${text(l.note)}</small>` : ''
          return `          <li><a class="sxbar__link" href="${attr(l.href)}"><span>${text(l.label)}</span>${note}</a></li>`
        })
        .join('\n')
      return `      <section class="sxbar__panel" id="${id}" aria-labelledby="${id}-title" hidden>
        <h2 class="sxbar__panel-title" id="${id}-title">${text(item.panel!.title)}</h2>
        <ul class="sxbar__links">
${links}
        </ul>
      </section>`
    })
    .join('\n')
  const drawer = panels
    ? `
  <div class="sxbar__drawer">
    <div class="sxbar__tray">
      <button class="sxbar__tool sxbar__close" type="button" data-sxbar-close aria-label="Close panel">${ICON_CLOSE}</button>
${panels}
    </div>
  </div>`
    : ''
  return `<nav class="sxbar" data-sxbar${c.side === 'right' ? ' data-side="right"' : ''} aria-label="Main">
  <div class="sxbar__scroll">
    <div class="sxbar__slab">
${brand}      <ul class="sxbar__keys">
${rows}
      </ul>
      <div class="sxbar__tools">
        <button class="sxbar__tool" type="button" data-sxbar-collapse aria-expanded="true" aria-label="Collapse sidebar">${ICON_COLLAPSE}</button>
        <button class="sxbar__tool" type="button" data-sxbar-theme aria-label="Switch theme">${ICON_THEME}</button>
      </div>
    </div>
  </div>${drawer}
</nav>`
}

/** The row of social links to paste into a footer; empty when there are none. */
export function socialMarkup(c: BarConfig): string {
  if (c.socials.length === 0) return ''
  const rows = c.socials
    .map(
      (s) => `  <li class="sxsocial__item">
    <a class="sxsocial__link" href="${attr(s.href)}" target="_blank" rel="noopener" style="--sx-tint:${s.tint}">
      <span class="sxsocial__icon" style="background-image:url('${s.sheet}');--sx-cols:${s.cols};--sx-rows:${s.rows}" data-frames="${s.frames}" data-fps="${s.fps}"></span>
      <span class="sxsocial__name">${text(s.label)}</span>
    </a>
  </li>`
    )
    .join('\n')
  return `<ul class="sxsocial" data-sxsocial aria-label="Social links">
${rows}
</ul>`
}

const PAGE_CSS = String.raw`
    :root {
      color-scheme: light dark;
      --page: light-dark(#e7e9f1, #0c0d14);
      --ink: light-dark(#14151f, #eceef6);
      --soft: light-dark(#565c70, #9fa5bd);
      --card: light-dark(#ffffff, #171925);
      --edge: light-dark(#c3c9da, #040509);
    }
    /* A stand-in for your site's footer, so the social icons have somewhere to sit. */
    .footer {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px 28px;
      margin: 34px 0 0;
      padding: 12px 14px 10px 28px;
      border-radius: 30px;
      background: var(--card);
      box-shadow: 0 5px 0 var(--edge);
    }
    .footer__name { margin: 0; font-size: 21px; font-weight: 800; letter-spacing: -0.02em; }
    .footer__note { margin: 2px 0 0; color: var(--soft); font-size: 15px; }
    :root[data-theme='dark'] { color-scheme: dark; }
    :root[data-theme='light'] { color-scheme: light; }
    body {
      display: flex;
      min-height: 100vh;
      margin: 0;
      background: var(--page);
      color: var(--ink);
      font-family: ui-rounded, 'SF Pro Rounded', 'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif;
      font-size: 17px;
      line-height: 1.55;
      transition: background-color 0.3s, color 0.3s;
    }
    body.right { flex-direction: row-reverse; }
    main {
      flex: 1;
      min-width: 0;
      max-width: 46rem;
      padding: clamp(28px, 6vw, 80px) clamp(20px, 5vw, 64px) 96px;
    }
    h1 {
      margin: 0 0 14px;
      font-size: clamp(36px, 5.4vw, 60px);
      font-weight: 800;
      letter-spacing: -0.035em;
      line-height: 1.02;
    }
    h2 { margin: 56px 0 14px; font-size: 24px; font-weight: 750; letter-spacing: -0.02em; }
    p { margin: 0 0 14px; }
    .lede { max-width: 34rem; color: var(--soft); font-size: 19px; }
    ol { margin: 0; padding: 0; list-style: none; counter-reset: step; }
    ol > li { position: relative; margin-top: 30px; padding-left: 58px; counter-increment: step; }
    ol > li::before {
      content: counter(step);
      position: absolute;
      left: 0;
      top: -5px;
      display: grid;
      place-items: center;
      width: 40px;
      height: 40px;
      border-radius: 14px;
      background: var(--card);
      box-shadow: 0 4px 0 var(--edge);
      font-weight: 800;
    }
    h3 { margin: 0 0 6px; font-size: 18px; font-weight: 700; }
    code { font-family: ui-monospace, 'Cascadia Code', Consolas, monospace; font-size: 0.86em; }
    p code, dt code { padding: 2px 6px; border-radius: 7px; background: var(--card); box-shadow: 0 2px 0 var(--edge); }
    .code { position: relative; margin: 12px 0 0; }
    pre {
      max-height: 22rem;
      margin: 0;
      padding: 18px 20px;
      overflow: auto;
      border-radius: 18px;
      background: var(--card);
      box-shadow: 0 5px 0 var(--edge);
      line-height: 1.5;
      tab-size: 2;
    }
    .copy {
      position: absolute;
      top: 10px;
      right: 10px;
      padding: 7px 12px;
      border: 0;
      border-radius: 11px;
      background: var(--ink);
      color: var(--page);
      font: inherit;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
    }
    .copy:active { translate: 0 2px; }
    dl { display: grid; grid-template-columns: max-content 1fr; gap: 12px 22px; margin: 0; }
    dt { white-space: nowrap; }
    dd { margin: 0; color: var(--soft); }
    @media (max-width: 760px) {
      dl { grid-template-columns: 1fr; gap: 4px; }
      dd { margin-bottom: 12px; }
    }
`

/** A page that shows the bar working and explains how to install it. */
export function demoPage(c: BarConfig): string {
  const nav = sidebarMarkup(c)
  const indented = nav.replace(/^/gm, '  ')
  const sharpTo = Math.floor(c.iconPx / 2)
  const head = `<link rel="stylesheet" href="sidebar.css">
<script src="sidebar.js" defer></script>`
  const layout =
    c.side === 'right'
      ? `<body style="display:flex; margin:0">
  <main style="flex:1; min-width:0"> ...your page... </main>
  <nav class="sxbar" data-sxbar data-side="right"> ... </nav>
</body>`
      : `<body style="display:flex; margin:0">
  <nav class="sxbar" data-sxbar> ... </nav>
  <main style="flex:1; min-width:0"> ...your page... </main>
</body>`
  const title = c.title.trim() || 'Sidebar'
  const hasPanels = c.items.some((item) => item.panel)
  const panelNotes = hasPanels
    ? `
    <h2>Panels</h2>
    <p>A link with an arrow opens a panel beside the bar instead of leaving the page. The panel is the <code>&lt;section class="sxbar__panel"&gt;</code> whose <code>id</code> matches the link's <code>aria-controls</code>. Change what it lists, or put anything else in it: a search box, a short form, a list of people.</p>
    <p>It goes away when the visitor presses Escape, the close button, the same link again, or anywhere outside the bar. To make it a plain link again, remove its <code>aria-controls</code> and <code>aria-expanded</code>.</p>
`
    : ''
  const social = socialMarkup(c)
  const footerPreview = social
    ? `
    <div class="footer">
      <div>
        <p class="footer__name">${text(title)}</p>
        <p class="footer__note">Your footer icons. Point at one.</p>
      </div>
${social.replace(/^/gm, '      ')}
    </div>
`
    : ''
  const socialStep = social
    ? `      <li>
        <h3>Paste the social icons into your footer</h3>
        <p>Point each <code>href</code> at your own profile. This block needs the same two files as the bar and nothing more, so it also works on a page that has no bar.</p>
        <div class="code"><pre><code>${text(social)}</code></pre></div>
      </li>
`
    : ''
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${text(title)} sidebar preview</title>
  <link rel="stylesheet" href="sidebar.css">
  <style>${PAGE_CSS}  </style>
</head>
<body${c.side === 'right' ? ' class="right"' : ''}>
${indented}

  <main>
    <h1>Your sidebar is ready</h1>
    <p class="lede">This page is a preview. Point at the icons${hasPanels ? ', open a panel from a link with an arrow' : ''}, switch the theme with the button at the foot of the bar, then follow the steps below to put it on your own site.</p>
${footerPreview}
    <h2>Add it to your site</h2>
    <ol>
      <li>
        <h3>Copy the files</h3>
        <p>Put <code>sidebar.css</code>, <code>sidebar.js</code> and the <code>icons</code> folder next to your page.</p>
      </li>
      <li>
        <h3>Link them in your page's head</h3>
        <div class="code"><pre><code>${text(head)}</code></pre></div>
      </li>
      <li>
        <h3>Paste the bar where your page starts</h3>
        <p>Point each <code>href</code> at one of your pages. The link that matches the address lights up by itself; to choose it yourself, add <code>aria-current="page"</code> to that link.</p>
        <div class="code"><pre><code>${text(nav)}</code></pre></div>
      </li>
      <li>
        <h3>Let your content sit beside it</h3>
        <p>The bar is a full-height column that stays put while the page scrolls. Give it a flex parent:</p>
        <div class="code"><pre><code>${text(layout)}</code></pre></div>
      </li>
${socialStep}    </ol>
${panelNotes}
    <h2>Light and dark</h2>
    <p>The bar follows each visitor's system theme. The button at its foot switches by setting <code>data-theme</code> on <code>&lt;html&gt;</code>, and remembers the choice. The new theme spreads across the page from the button; add <code>data-sxbar-theme="instant"</code> to the button if you'd rather it changed at once.</p>
    <p>If your site has its own switch, delete that button: the bar also follows a <code>dark</code> or <code>light</code> class, or a <code>data-theme</code> attribute, on any element around it.</p>

    <h2>Make it yours</h2>
    <p>Set these on <code>.sxbar</code> in your own stylesheet.</p>
    <dl>
      <dt><code>--sx-accent</code></dt><dd>Color of the brand ball and the focus ring.</dd>
      <dt><code>--sx-tint</code></dt><dd>Set on each link: the color it lights up in. It was taken from the link's icon.</dd>
      <dt><code>--sx-width</code></dt><dd>Width when open. The default is 272px.</dd>
      <dt><code>--sx-icon</code></dt><dd>Icon size; the links and the collapsed bar grow with it. The default is 56px. The icons were rendered at ${c.iconPx}px, so they stay sharp up to ${sharpTo}px on high-density screens.</dd>
      <dt><code>--sx-panel</code></dt><dd>Width of the panel. The default is 288px.</dd>
      <dt><code>--sx-font</code></dt><dd>Typeface. It uses your site's font unless you set one.</dd>
      <dt><code>--sx-idle</code></dt><dd>Set it to <code>paused</code> to stop the slow float of the current page's icon.</dd>${social ? '\n      <dt><code>--sx-social</code></dt><dd>Set on <code>.sxsocial</code>: size of the footer icons. The default is 66px.</dd>' : ''}
    </dl>
  </main>

  <script src="sidebar.js"></script>
  <script>
    // Preview page only: a Copy button on each code sample.
    document.querySelectorAll('.code').forEach(function (box) {
      var button = document.createElement('button')
      button.type = 'button'
      button.className = 'copy'
      button.textContent = 'Copy'
      button.addEventListener('click', function () {
        navigator.clipboard.writeText(box.querySelector('pre').textContent).then(function () {
          button.textContent = 'Copied'
          setTimeout(function () { button.textContent = 'Copy' }, 1400)
        })
      })
      box.appendChild(button)
    })
  </script>
</body>
</html>
`
}
