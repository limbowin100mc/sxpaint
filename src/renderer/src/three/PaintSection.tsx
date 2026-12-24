import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Brush, Eye, EyeOff, Flame, Grid3x3, Layers, Paintbrush, Trash2 } from 'lucide-react'
import { toHex } from '../engine/color'
import { ui, useUi } from '../state/store'
import { IconButton, Select, Slider, Toggle } from '../ui/kit'
import { hasPaint, paintMemoryMB, paintSize, PAINT_SIZES } from './paint'
import { bakeObject, paintObject, unwrapForPaint, type PaintLayerSpec } from './paint-ops'
import { pictureCanvas } from './pictures'
import type { SceneLayer } from './scene-layer'
import { useThreeTool } from './state'
import { gridOf, TILE_COUNTS, tilesOf } from './tiles'
import { PAINT_BLENDS, type ObjectData, type PaintBlend, type PaintLayer, type PaintMask, type PaintMaskKind } from './types'

interface Edit {
  change: (mutate: (s: SceneLayer) => void) => void
  commit: () => void
}

const MASK_LABELS: Record<PaintMaskKind, string> = {
  painted: 'Painted strokes',
  full: 'Everywhere',
  edges: 'Edges (wear)',
  cavities: 'Creases (dirt)',
  occlusion: 'Shade (occlusion)'
}

const BLEND_LABELS: Record<PaintBlend, string> = { normal: 'Normal', multiply: 'Multiply', screen: 'Screen', overlay: 'Overlay', add: 'Add' }

/** Ready-made layers to start from. */
const PRESETS: { label: string; icon: ReactNode; spec: (o: ObjectData) => PaintLayerSpec }[] = [
  { label: 'Paint', icon: <Brush size={14} />, spec: () => ({ name: 'Paint', mask: 'painted' }) },
  { label: 'Fill', icon: <Layers size={14} />, spec: (o) => ({ name: 'Fill', color: o.color === '#ffffff' ? '#d9d4cc' : o.color, mask: 'full' }) },
  { label: 'Edge wear', icon: <Flame size={14} />, spec: () => ({ name: 'Edge wear', color: '#d8cdb8', roughness: 0.75, height: -0.2, mask: { kind: 'edges', amount: 0.4, sharpness: 0.75, noise: 0.45, noise_scale: 12 } }) },
  { label: 'Dirt', icon: <Paintbrush size={14} />, spec: () => ({ name: 'Dirt', color: '#4a3a2c', blend: 'multiply', opacity: 0.7, roughness: 0.9, mask: { kind: 'cavities', amount: 0.5, noise: 0.3, noise_scale: 6 } }) }
]

const TILE_LABELS: Record<number, string> = { 1: '1 texture', 4: '4 tiles, twice as sharp', 9: '9 tiles, 3 times as sharp', 16: '16 tiles, 4 times as sharp' }

function memoryNote(object: ObjectData): string {
  const mb = paintMemoryMB(object, paintSize(object), tilesOf(object))
  return `Uses about ${mb < 1000 ? `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`} of video memory.`
}

function maskOf(l: PaintLayer): PaintMask {
  return l.mask ?? { kind: l.paint ? 'painted' : 'full' }
}

/** The object's colour picture, or squares that show how it is stretched, over the whole of a square canvas. */
export function drawFlat(ctx: CanvasRenderingContext2D, scene: SceneLayer, object: ObjectData, S: number, squares = false): void {
  // Tiles stand side by side, each with a material of its own.
  const grid = gridOf(object), cell = S / grid
  ctx.fillStyle = '#1b1b1d'
  ctx.fillRect(0, 0, S, S)
  if (squares) {
    const n = 16 * grid
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      ctx.fillStyle = (x + y) % 2 ? '#5a5a5a' : '#3a3a3a'
      ctx.fillRect((x * S) / n, (y * S) / n, S / n + 1, S / n + 1)
    }
  } else {
    const mats = [scene.objectMesh(object.id)?.mesh.material ?? []].flat() as { map?: { image?: CanvasImageSource } | null; color?: { getStyle(): string } }[]
    mats.forEach((m, i) => {
      // Without a picture the whole of it is the material's colour.
      ctx.fillStyle = m?.color?.getStyle() ?? '#1b1b1d'
      if (!m?.map?.image) ctx.fillRect((i % grid) * cell, Math.floor(i / grid) * cell, cell, cell)
      if (m?.map?.image) ctx.drawImage(m.map.image, (i % grid) * cell, Math.floor(i / grid) * cell, cell, cell)
    })
  }
  if (grid > 1) {
    ctx.strokeStyle = 'rgba(255,255,255,0.7)'
    for (let i = 1; i < grid; i++) {
      ctx.strokeRect(i * cell, -1, 0, S + 2)
      ctx.strokeRect(-1, i * cell, S + 2, 0)
    }
  }
}

/** The object's colour picture with its UV islands drawn over it. */
function UvPreview({ scene, object }: { scene: SceneLayer; object: ObjectData }): ReactNode {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const c = ref.current
    const drawn = scene.objectMesh(object.id)
    if (!c || !drawn) return
    const ctx = c.getContext('2d')!, cell = c.width / gridOf(object)
    drawFlat(ctx, scene, object, c.width)
    const uv = drawn.geometry.getAttribute('uv')
    if (!uv) return
    const index = drawn.geometry.index
    const count = index ? index.count : uv.count
    ctx.strokeStyle = 'rgba(255,255,255,0.35)'
    ctx.lineWidth = 0.5
    ctx.beginPath()
    for (let t = 0; t + 2 < count && t < 60000 * 3; t += 3) {
      const at = (k: number): number => (index ? index.getX(k) : k)
      for (let k = 0; k < 3; k++) {
        const i = at(t + k)
        const x = uv.getX(i) * cell, y = uv.getY(i) * cell
        if (k === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.closePath()
    }
    ctx.stroke()
  })
  return <canvas ref={ref} className="three-uv" width={232} height={232} aria-label="UV layout with the painted colour" />
}

/**
 * Paint layers for the selected object, like Substance Painter's: each puts
 * colour, roughness, metal and height where its mask says, from strokes or
 * from the model's shape. Ends with baking them into the model.
 */
export function PaintSection({ scene, object, edit }: { scene: SceneLayer; object: ObjectData; edit: Edit }): ReactNode {
  const active = useThreeTool((s) => s.paintLayer)
  const mode = useThreeTool((s) => s.mode)
  const set = useThreeTool((s) => s.set)
  const primary = useUi((s) => s.primary)
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState('')
  const [uv, setUv] = useState(false)
  const [withAo, setWithAo] = useState(true)
  const layers = object.paint?.layers ?? []
  const current = layers.find((l) => l.id === active) ?? layers[layers.length - 1]

  const run = (what: string, job: () => Promise<unknown>): void => {
    if (busy) return
    setBusy(what)
    setNote('')
    void job()
      .catch((e: Error) => setNote(e.message))
      .finally(() => {
        setBusy('')
        useThreeTool.getState().bump()
      })
  }
  const add = (spec: PaintLayerSpec): void =>
    run('Adding a layer…', async () => {
      const out = await paintObject(scene, object.id, { add: [spec] }, `Add paint layer ${spec.name ?? ''}`.trim())
      if (out.unwrap?.unwrapped) setNote(`Unwrapped into ${out.unwrap.charts} islands for painting.`)
      set({ paintLayer: out.layers[out.layers.length - 1]?.id as string })
    })
  const setLayer = (id: string, patch: Partial<PaintLayer>): void => {
    const next = { ...object.paint!, layers: layers.map((l) => (l.id === id ? { ...l, ...patch } : l)) }
    edit.change((s) => s.updateObject(object.id, { paint: next }))
  }
  const setMask = (l: PaintLayer, patch: Partial<PaintMask>): void => setLayer(l.id, { mask: { ...maskOf(l), ...patch } })
  const remove = (id: string): void =>
    run('Removing…', async () => {
      await paintObject(scene, object.id, { remove: [id] }, 'Remove paint layer')
    })
  const move = (id: string, by: number): void => {
    const i = layers.findIndex((l) => l.id === id)
    const j = i + by
    if (i < 0 || j < 0 || j >= layers.length) return
    const order = layers.map((l) => l.id)
    ;[order[i], order[j]] = [order[j], order[i]]
    run('Moving…', () => paintObject(scene, object.id, { order }, 'Move paint layer'))
  }

  const drawn = scene.objectMesh(object.id)
  const hasUv = !!drawn?.geometry.getAttribute('uv')
  const strokeLayer = current && maskOf(current).kind === 'painted'

  return (
    <div className="three-paint">
      <span className="three-section__subtitle">Paint</span>
      {!layers.length && <span className="three-note">Layers of colour, wear and dirt on the model, painted by hand or from its shape.</span>}
      <div className="three-row-buttons three-row-buttons--wrap">
        {PRESETS.map((p) => (
          <button key={p.label} type="button" className="btn" disabled={!!busy} onClick={() => add(p.spec(object))}>
            {p.icon}
            {p.label}
          </button>
        ))}
      </div>
      {layers.length > 0 && (
        <div className="three-paint__layers" role="list" aria-label="Paint layers, top first">
          {[...layers].reverse().map((l) => (
            <div key={l.id} role="listitem" className="three-row" data-active={l.id === current?.id} onClick={() => set({ paintLayer: l.id })}>
              <span className="three-row__name">
                <span className="three-row__dot" style={{ background: l.color ?? (l.paint ? 'conic-gradient(#e44, #ec4, #4c8, #48e, #e44)' : '#888') }} />
                <span>{l.name}</span>
              </span>
              <span className="three-paint__kind">{MASK_LABELS[maskOf(l).kind]}</span>
              <span className="three-row__actions">
                <IconButton label={l.visible === false ? `Show ${l.name}` : `Hide ${l.name}`} small pressed={l.visible === false} onClick={() => setLayer(l.id, { visible: l.visible === false ? undefined : false })}>
                  {l.visible === false ? <EyeOff size={14} /> : <Eye size={14} />}
                </IconButton>
                <IconButton label={`Delete ${l.name}`} small onClick={() => remove(l.id)}>
                  <Trash2 size={14} />
                </IconButton>
              </span>
            </div>
          ))}
        </div>
      )}
      {current && (
        <div className="three-paint__layer">
          <div className="three-row-buttons">
            <input className="input" value={current.name} maxLength={60} aria-label="Layer name" onChange={(e) => setLayer(current.id, { name: e.target.value || current.name })} onBlur={edit.commit} />
            <button type="button" className="btn btn--ghost" disabled={layers[0]?.id === current.id || !!busy} onClick={() => move(current.id, -1)}>Down</button>
            <button type="button" className="btn btn--ghost" disabled={layers[layers.length - 1]?.id === current.id || !!busy} onClick={() => move(current.id, 1)}>Up</button>
          </div>
          {strokeLayer && (
            <button type="button" className="three-toggle" aria-pressed={mode === 'paint'} onClick={() => set({ mode: mode === 'paint' ? 'select' : 'paint', paintLayer: current.id })}>
              <Brush size={15} />
              {mode === 'paint' ? 'Painting on this layer' : 'Paint on the model'}
            </button>
          )}
          <div className="three-color">
            <span className="three-color__swatch" style={{ background: current.color ?? 'transparent' }} />
            <button type="button" className="btn" onClick={() => { setLayer(current.id, { color: toHex(primary) }); edit.commit() }}>
              <span className="three-row__dot" style={{ background: toHex(primary) }} />
              Use primary color
            </button>
            {current.color && current.paint && (
              <button type="button" className="btn btn--ghost" onClick={() => { setLayer(current.id, { color: undefined }); edit.commit() }}>Stroke colors</button>
            )}
          </div>
          <Select<PaintMaskKind>
            label="Where"
            value={maskOf(current).kind}
            onChange={(kind) => { setMask(current, { kind }); edit.commit() }}
            options={(Object.keys(MASK_LABELS) as PaintMaskKind[]).map((k) => ({ value: k, label: MASK_LABELS[k] }))}
          />
          {['edges', 'cavities', 'occlusion'].includes(maskOf(current).kind) && (
            <>
              <Slider block label="Amount" value={maskOf(current).amount ?? 0.5} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(amount) => setMask(current, { amount })} onCommit={edit.commit} />
              <Slider block label="Sharpness" value={maskOf(current).sharpness ?? 0.5} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(sharpness) => setMask(current, { sharpness })} onCommit={edit.commit} />
            </>
          )}
          {maskOf(current).kind !== 'painted' && (
            <>
              <Slider block label="Break up" value={maskOf(current).noise ?? 0} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(noise) => setMask(current, { noise: noise || undefined })} onCommit={edit.commit} />
              {(maskOf(current).noise ?? 0) > 0 && (
                <>
                  <Slider block label="Patch size" value={maskOf(current).noiseScale ?? 8} min={0.5} max={60} step={0.5} curve onChange={(noiseScale) => setMask(current, { noiseScale })} onCommit={edit.commit} />
                  <button type="button" className="btn btn--ghost" onClick={() => { setMask(current, { seed: Math.floor(Math.random() * 99999) }); edit.commit() }}>New pattern</button>
                </>
              )}
              <Toggle label="Invert" checked={!!maskOf(current).invert} onChange={(invert) => { setMask(current, { invert: invert || undefined }); edit.commit() }} />
            </>
          )}
          <Slider block label="Opacity" value={current.opacity ?? 1} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(opacity) => setLayer(current.id, { opacity })} onCommit={edit.commit} />
          <Select<PaintBlend>
            label="Blend"
            value={current.blend ?? 'normal'}
            onChange={(blend) => { setLayer(current.id, { blend: blend === 'normal' ? undefined : blend }); edit.commit() }}
            options={PAINT_BLENDS.map((b) => ({ value: b, label: BLEND_LABELS[b] }))}
          />
          {(['roughness', 'metalness', 'height'] as const).map((key) => {
            const label = key === 'roughness' ? 'Roughness' : key === 'metalness' ? 'Metal' : 'Height'
            const on = current[key] !== undefined
            return (
              <div key={key}>
                <Toggle label={`Changes ${label.toLowerCase()}`} checked={on} onChange={(v) => { setLayer(current.id, { [key]: v ? (key === 'height' ? -0.3 : 0.5) : undefined }); edit.commit() }} />
                {on && (
                  <Slider block label={label} value={current[key]!} min={key === 'height' ? -1 : 0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => setLayer(current.id, { [key]: v })} onCommit={edit.commit} />
                )}
              </div>
            )
          })}
          {current.paint && pictureCanvas(current.paint) && (
            <button type="button" className="btn btn--ghost" disabled={!!busy} onClick={() => run('Clearing…', () => paintObject(scene, object.id, { clear: [current.id] }, 'Clear paint strokes'))}>
              Clear strokes
            </button>
          )}
        </div>
      )}
      {(hasUv || hasPaint(object)) && (
        <>
          <Select<string>
            label="Texture size"
            value={String(paintSize(object))}
            onChange={(v) => run('Resizing…', () => paintObject(scene, object.id, { size: Number(v) }, 'Change paint texture size'))}
            options={PAINT_SIZES.map((s) => ({ value: String(s), label: `${s} × ${s}` }))}
          />
          <Select<string>
            label="Tiles"
            value={String(tilesOf(object))}
            onChange={(v) => run('Changing the tiles…', () => paintObject(scene, object.id, { tiles: Number(v) }, 'Change paint tiles'))}
            options={TILE_COUNTS.map((n) => ({ value: String(n), label: TILE_LABELS[n] }))}
          />
          <span className="three-note">{memoryNote(object)}</span>
          <Toggle label="Show UV layout" checked={uv} onChange={setUv} />
          {uv && <UvPreview scene={scene} object={object} />}
        </>
      )}
      <div className="three-row-buttons three-row-buttons--wrap">
        <button type="button" className="btn" disabled={!!busy} onClick={() => run('Unwrapping…', async () => {
          const r = await unwrapForPaint(scene, object.id, { force: true })
          setNote(`Unwrapped into ${r.charts} islands, filling ${Math.round((r.utilization ?? 0) * 100)}% of the texture.${r.dropped.length ? ` Dropped: ${r.dropped.join(', ')}.` : ''}`)
        })}>
          <Grid3x3 size={14} />
          Unwrap UVs
        </button>
        {hasPaint(object) && (
          <button type="button" className="btn" disabled={!!busy} onClick={() => run('Baking…', async () => {
            const r = await bakeObject(scene, object.id, { occlusion: withAo })
            set({ paintLayer: null })
            ui().toast(`Baked ${r.pictures.join(', ')} into ${object.name}`)
          })}>
            <Flame size={14} />
            Bake into model
          </button>
        )}
      </div>
      {hasPaint(object) && <Toggle label="Bake shade (ambient occlusion) too" checked={withAo} onChange={setWithAo} />}
      {(busy || note) && <span className="three-note" aria-live="polite">{busy || note}</span>}
    </div>
  )
}
