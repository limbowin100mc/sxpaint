// Web component export (MCP export_web_component): the document as a looping
// video with a poster, plus "slots", layers left out of the video and placed
// on top as HTML at the same spot, so a site can swap in its own text, logo or
// button. Written as a React component (TSX + CSS) and as a plain custom
// element with native <slot>s, with a preview page.

import { editor } from '../engine/editor'
import { createCanvas, ctx2d } from '../engine/geom'
import type { JobContext } from '../engine/jobs'
import type { Layer } from '../engine/layer'
import { renderFrame } from '../fx/compose'
import { exportAnimation, formatSupported, lastExportHadSound } from '../motion/export'
import { inFolder } from './sidebar'

export class ComponentExportError extends Error {}

type Params = Record<string, unknown>

const fail = (msg: string): never => {
  throw new ComponentExportError(msg)
}

interface Slot {
  name: string
  layer: Layer
  /** Share of the canvas, 0 to 100. */
  box: { left: number; top: number; width: number; height: number }
  file: string | null
}

const words = (s: string): string[] => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean)

/** "gold coin promo" → GoldCoinPromo / gold-coin-promo. */
export function componentNames(raw: string): { pascal: string; kebab: string; tag: string } {
  let w = words(raw)
  if (!w.length) w = ['promo']
  if (/^\d/.test(w[0])) w = ['sx', ...w]
  const pascal = w.map((x) => x[0].toUpperCase() + x.slice(1).toLowerCase()).join('')
  const kebab = w.map((x) => x.toLowerCase()).join('-')
  return { pascal, kebab, tag: kebab.includes('-') ? kebab : `sx-${kebab}` }
}

const pct = (v: number): number => Math.round(v * 10000) / 100

/** The box the layer's pixels fill, at time t, in canvas pixels; null when it is empty. */
function slotPicture(layer: Layer, t: number): { canvas: HTMLCanvasElement; x: number; y: number; w: number; h: number } | null {
  const W = editor.width, H = editor.height
  const full = createCanvas(W, H)
  const c = ctx2d(full)
  const was = layer.visible
  layer.visible = true
  try {
    renderFrame(c, [layer], t, editor.motion, W, H)
  } finally {
    layer.visible = was
  }
  const { data } = c.getImageData(0, 0, W, H)
  let x0 = W, y0 = H, x1 = -1, y1 = -1
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (data[(y * W + x) * 4 + 3] < 8) continue
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
  }
  if (x1 < 0) return null
  const w = x1 - x0 + 1, h = y1 - y0 + 1
  const out = createCanvas(w, h)
  ctx2d(out).drawImage(full, x0, y0, w, h, 0, 0, w, h)
  return { canvas: out, x: x0, y: y0, w, h }
}

async function encode(c: HTMLCanvasElement, type: 'image/png' | 'image/webp', quality?: number): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((res) => c.toBlob(res, type, quality))
  if (!blob) throw new Error('A picture could not be encoded.')
  return new Uint8Array(await blob.arrayBuffer())
}

const enc = new TextEncoder()

export async function exportWebComponent(p: Params, resolveLayer: (v: unknown) => Layer, job?: JobContext): Promise<Record<string, unknown>> {
  const api = window.sxpaint
  if (!api) fail('Exporting needs the sxpaint desktop app.')
  const folder = typeof p.folder === 'string' ? p.folder.trim() : ''
  if (!folder) fail('folder is required: where the component\'s files go.')
  const names = componentNames(typeof p.name === 'string' && p.name.trim() ? p.name : editor.name && editor.name !== 'Untitled' ? editor.name.replace(/\.[a-z0-9]+$/i, '') : 'promo')
  const W = editor.width, H = editor.height
  const animated = editor.layers.some((l) => l.motion || l.generator) || !!editor.motion.camera
  const scale = p.scale === undefined ? 1 : Math.min(1, Math.max(0.1, Number(p.scale)))
  if (!Number.isFinite(scale)) fail('scale must be a number from 0.1 to 1.')
  // Formats: both videos by default, whichever this system records.
  let formats: ('webm' | 'mp4')[] = []
  if (p.formats !== undefined) {
    if (!Array.isArray(p.formats) || p.formats.some((f) => f !== 'webm' && f !== 'mp4')) fail('formats must list webm and/or mp4.')
    formats = [...new Set(p.formats as ('webm' | 'mp4')[])]
    for (const f of formats) if (!formatSupported(f)) fail(`This system can't make ${f.toUpperCase()}. Leave it out of formats.`)
    if (formats.length && !animated) fail('Nothing is animated, so there is no video to make. Leave formats out for a still component, or animate_layer first.')
  } else if (animated) {
    formats = (['webm', 'mp4'] as const).filter((f) => formatSupported(f))
    if (!formats.length) fail('This system can\'t make video.')
  }
  const posterAt = p.poster_time === undefined ? 0 : Math.max(0, Math.min(editor.motion.duration, Number(p.poster_time)))
  if (!Number.isFinite(posterAt)) fail('poster_time must be a number of seconds.')

  // Slots: layers placed as HTML on top of the video.
  const slots: Slot[] = []
  if (p.slots !== undefined) {
    if (!Array.isArray(p.slots)) fail('slots must be a list like [{ "layer": "<layer id or name>", "name": "title" }].')
    ;(p.slots as unknown[]).forEach((raw, i) => {
      const s = (typeof raw === 'string' ? { layer: raw } : raw ?? {}) as { layer?: unknown; name?: unknown }
      if (s.layer === undefined) fail(`slots[${i}].layer is required.`)
      const layer = resolveLayer(s.layer)
      if (layer.id === editor.layers[0]?.id) fail(`slots[${i}]: ${layer.name} is the bottom layer, the picture's base; it can't be a slot.`)
      const name = componentNames(typeof s.name === 'string' && s.name.trim() ? s.name : layer.name).kebab
      if (slots.some((x) => x.name === name)) fail(`slots[${i}]: there is already a slot called "${name}". Give each a different name.`)
      if (slots.some((x) => x.layer.id === layer.id)) fail(`slots[${i}]: ${layer.name} is already a slot.`)
      slots.push({ name, layer, box: { left: 0, top: 0, width: 0, height: 0 }, file: null })
    })
  }

  const files: { path: string; bytes: Uint8Array }[] = []
  const hidden = slots.map((s) => [s.layer, s.layer.visible] as const)
  let sound = false
  try {
    // The slots' pictures at the poster's moment, then the rest without them.
    for (const s of slots) {
      const pic = slotPicture(s.layer, posterAt)
      if (!pic) fail(`The slot layer ${s.layer.name} is empty at ${posterAt} s, so there is nothing to place.`)
      s.box = { left: pct(pic!.x / W), top: pct(pic!.y / H), width: pct(pic!.w / W), height: pct(pic!.h / H) }
      s.file = `${names.kebab}-${s.name}.png`
      files.push({ path: s.file, bytes: await encode(pic!.canvas, 'image/png') })
    }
    for (const s of slots) s.layer.visible = false
    const pw = Math.max(2, Math.round(W * scale)), ph = Math.max(2, Math.round(H * scale))
    const poster = createCanvas(pw, ph)
    const pc = ctx2d(poster)
    pc.fillStyle = '#ffffff'
    pc.fillRect(0, 0, pw, ph)
    pc.setTransform(pw / W, 0, 0, ph / H, 0, 0)
    pc.imageSmoothingQuality = 'high'
    renderFrame(pc, editor.layers, posterAt, editor.motion, W, H)
    files.push({ path: `${names.kebab}-poster.webp`, bytes: await encode(poster, 'image/webp', 0.9) })
    for (let i = 0; i < formats.length; i++) {
      const f = formats[i]
      const bytes = await exportAnimation({
        format: f, scale, repeat: 1, background: '#ffffff', signal: job?.signal,
        onProgress: job ? (d) => job.progress((i + d) / formats.length * 0.9, `encoding ${f}`) : undefined
      })
      if (editor.motion.audio) sound = sound || lastExportHadSound
      files.push({ path: `${names.kebab}.${f}`, bytes })
    }
  } finally {
    for (const [layer, was] of hidden) layer.visible = was
  }
  job?.progress(0.94, 'writing the component')
  const spec: ComponentSpec = {
    ...names, width: W, height: H, formats, poster: `${names.kebab}-poster.webp`, posterAt, sound,
    duration: editor.motion.duration, slots: slots.map((s) => ({ name: s.name, file: s.file!, box: s.box, label: s.layer.name }))
  }
  files.push({ path: `${names.kebab}.css`, bytes: enc.encode(cssFile(spec)) })
  files.push({ path: `${names.pascal}.tsx`, bytes: enc.encode(reactFile(spec)) })
  files.push({ path: `${names.kebab}.js`, bytes: enc.encode(elementFile(spec)) })
  files.push({ path: 'index.html', bytes: enc.encode(previewPage(spec)) })
  for (const f of files) await api!.writeFile(inFolder(folder, f.path), f.bytes)
  return {
    folder, component: names.pascal, tag: names.tag, preview: inFolder(folder, 'index.html'),
    files: files.map((f) => ({ path: f.path, bytes: f.bytes.length })), width: W, height: H,
    video: formats.length ? { formats, duration: editor.motion.duration, fps: editor.motion.fps, sound } : null,
    slots: spec.slots.map((s) => ({ name: s.name, layer: s.label, box: s.box }))
  }
}

interface ComponentSpec {
  pascal: string
  kebab: string
  tag: string
  width: number
  height: number
  formats: ('webm' | 'mp4')[]
  poster: string
  posterAt: number
  sound: boolean
  duration: number
  slots: { name: string; file: string; box: Slot['box']; label: string }[]
}

const box = (b: Slot['box']): string => `left:${b.left}%;top:${b.top}%;width:${b.width}%;height:${b.height}%`

function cssFile(s: ComponentSpec): string {
  const c = s.kebab
  return `/* ${s.pascal}, exported from sxpaint. The picture keeps its ${s.width} x ${s.height} shape at any width. */
.${c} {
  position: relative;
  width: 100%;
  aspect-ratio: ${s.width} / ${s.height};
  overflow: hidden;
}
.${c}__media {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.${c}__slot {
  position: absolute;
  display: flex;
  align-items: center;
  justify-content: center;
}
.${c}__slot > img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}
${s.slots.map((x) => `.${c}__slot--${x.name} { ${box(x.box).replace(/;/g, '; ')}; }`).join('\n')}
`
}

function reactFile(s: ComponentSpec): string {
  const slotType = s.slots.length ? s.slots.map((x) => `'${x.name}'`).join(' | ') : 'never'
  const video = s.formats.length
    ? `<video
        ref={video}
        className="${s.kebab}__media"
        poster={\`\${base}/${s.poster}\`}
        autoPlay
        muted={muted}
        loop
        playsInline
        preload="auto"
        aria-hidden="true"
      >
${s.formats.map((f) => `        <source src={\`\${base}/${s.kebab}.${f}\`} type="video/${f}" />`).join('\n')}
      </video>`
    : `<img className="${s.kebab}__media" src={\`\${base}/${s.poster}\`} alt="" />`
  return `'use client'
// ${s.pascal}: exported from sxpaint (${s.width} x ${s.height}${s.formats.length ? `, a ${s.duration} s loop` : ''}).
// Put the other files of this folder in public${'/'}${s.kebab} (or pass base), then:
//   <${s.pascal}${s.slots.length ? ` slots={{ ${s.slots[0].name}: <span>Your ${s.slots[0].name}</span> }}` : ''} />
// Each slot shows its picture from the design until you give it content of your own.
import { useEffect, useRef, type ReactNode } from 'react'
import './${s.kebab}.css'

export type ${s.pascal}Slot = ${slotType}

export interface ${s.pascal}Props {
  /** Where the video and pictures are served from. Default "/${s.kebab}". */
  base?: string
  /** Content for the slots, in place of the design's own pictures. */
  slots?: Partial<Record<${s.pascal}Slot, ReactNode>>
  /** ${s.sound ? 'The video has sound; browsers only autoplay it muted.' : 'The video has no sound.'} Default true. */
  muted?: boolean
  className?: string
  /** What the picture shows, for screen readers. Leave empty when it is decoration. */
  label?: string
}

const SLOTS: { name: ${s.pascal}Slot; file: string; alt: string }[] = [
${s.slots.map((x) => `  { name: '${x.name}', file: '${x.file}', alt: ${JSON.stringify(x.label)} }`).join(',\n')}
]

export default function ${s.pascal}({ base = '/${s.kebab}', slots, muted = true, className, label }: ${s.pascal}Props) {
  const video = useRef<HTMLVideoElement>(null)
  // People who ask for less motion see the still poster.
  useEffect(() => {
    const v = video.current
    if (!v || typeof window === 'undefined') return
    const still = window.matchMedia('(prefers-reduced-motion: reduce)')
    const apply = () => {
      if (still.matches) {
        v.pause()
        v.currentTime = ${s.posterAt}
      } else void v.play().catch(() => {})
    }
    apply()
    still.addEventListener('change', apply)
    return () => still.removeEventListener('change', apply)
  }, [])
  return (
    <div className={['${s.kebab}', className].filter(Boolean).join(' ')} role={label ? 'img' : undefined} aria-label={label || undefined}>
      ${video}
      {SLOTS.map((s) => (
        <div key={s.name} className={\`${s.kebab}__slot ${s.kebab}__slot--\${s.name}\`}>
          {slots?.[s.name] ?? <img src={\`\${base}/\${s.file}\`} alt={s.alt} />}
        </div>
      ))}
    </div>
  )
}
`
}

function elementFile(s: ComponentSpec): string {
  const media = s.formats.length
    ? `<video class="media" part="media" autoplay muted loop playsinline preload="auto" aria-hidden="true" poster="\${at('${s.poster}')}">${s.formats.map((f) => `<source src="\${at('${s.kebab}.${f}')}" type="video/${f}">`).join('')}</video>`
    : `<img class="media" part="media" src="\${at('${s.poster}')}" alt="">`
  return `// <${s.tag}>: exported from sxpaint (${s.width} x ${s.height}). A plain custom element, no framework.
// <script src="${s.kebab}.js"></script>
// <${s.tag}>${s.slots.length ? `<span slot="${s.slots[0].name}">Your ${s.slots[0].name}</span>` : ''}</${s.tag}>
// Files load from this script's folder, or from the element's base attribute.
(() => {
  const HERE = document.currentScript && document.currentScript.src ? new URL('.', document.currentScript.src).href : ''
  const SLOTS = ${JSON.stringify(s.slots.map((x) => ({ name: x.name, file: x.file, alt: x.label, box: x.box })))}
  class ${s.pascal}Element extends HTMLElement {
    connectedCallback() {
      if (this.shadowRoot) return
      const base = (this.getAttribute('base') || HERE).replace(/\\/?$/, '/')
      const at = (f) => base + f
      const root = this.attachShadow({ mode: 'open' })
      root.innerHTML = \`<style>
        :host { display: block; position: relative; width: 100%; aspect-ratio: ${s.width} / ${s.height}; overflow: hidden; }
        .media { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
        .slot { position: absolute; display: flex; align-items: center; justify-content: center; }
        .slot img { width: 100%; height: 100%; object-fit: contain; display: block; }
      </style>
      ${media}
      \${SLOTS.map((s) => \`<div class="slot" part="slot slot-\${s.name}" style="left:\${s.box.left}%;top:\${s.box.top}%;width:\${s.box.width}%;height:\${s.box.height}%"><slot name="\${s.name}"><img src="\${at(s.file)}" alt="\${s.alt.replace(/"/g, '&quot;')}"></slot></div>\`).join('')}\`
      const v = root.querySelector('video')
      if (!v) return
      const still = matchMedia('(prefers-reduced-motion: reduce)')
      const apply = () => {
        if (still.matches) {
          v.pause()
          v.currentTime = ${s.posterAt}
        } else v.play().catch(() => {})
      }
      apply()
      still.addEventListener('change', apply)
    }
  }
  if (!customElements.get('${s.tag}')) customElements.define('${s.tag}', ${s.pascal}Element)
})()
`
}

function previewPage(s: ComponentSpec): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${s.pascal}</title>
<style>
  body { margin: 0; padding: 32px; background: #f4f4f2; font: 15px/1.5 system-ui, sans-serif; color: #222; }
  main { max-width: ${Math.min(1100, s.width)}px; margin: 0 auto; display: grid; gap: 24px; }
  h1 { font-size: 18px; margin: 0; }
  p { margin: 0; color: #666; }
  code { background: #e8e8e4; padding: 1px 5px; border-radius: 4px; }
</style>
</head>
<body>
<main>
  <h1>${s.pascal}</h1>
  <p>The custom element <code>&lt;${s.tag}&gt;</code>${s.slots.length ? ` with ${s.slots.length === 1 ? 'its slot' : 'its slots'} (${s.slots.map((x) => `<code>${x.name}</code>`).join(', ')}) showing the design's own pictures` : ''}. The React version is <code>${s.pascal}.tsx</code>.</p>
  <${s.tag}></${s.tag}>
</main>
<script src="${s.kebab}.js"></script>
</body>
</html>
`
}
