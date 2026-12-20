// The Effects tab: the active layer's live effects (with keyframe diamonds
// while the timeline is open), one-click looks, clipping and track mattes,
// and the settings of a generator layer.

import { useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, ImageDown, Plus, Sparkles, Trash2, Wand2, X } from 'lucide-react'
import { editor } from '../engine/editor'
import type { Layer, LayerFx, MatteMode } from '../engine/layer'
import { useEditor } from '../hooks/useEditor'
import { fxKey } from '../motion/model'
import * as M from '../motion/motion'
import { ui } from '../state/store'
import { IconButton, Popover, Select, Slider, Toggle, tooltip } from '../ui/kit'
import * as F from './api'
import { FX_DEFS, FX_GROUPS, FX_LOOKS, fxDef, type FxParam } from './defs'
import { PARTICLE_STYLES, genDef } from './generators'
import './fx.css'

const MATTE_LABELS: Record<MatteMode, string> = {
  alpha: 'Alpha',
  'alpha-inverted': 'Alpha inverted',
  luma: 'Luma',
  'luma-inverted': 'Luma inverted'
}

function safe(fn: () => void): void {
  try {
    fn()
  } catch (err) {
    ui().toast((err as Error).message, 'error')
  }
}

/** One setting of an effect or generator. `keyable` shows a keyframe diamond for numbers. */
function ParamField({ p, value, layer, channel, onChange, onCommit }: {
  p: FxParam
  value: number | string
  layer: Layer
  channel?: string
  onChange: (v: number | string) => void
  onCommit: () => void
}): ReactNode {
  const open = M.useMotion((s) => s.open)
  const time = M.useMotion((s) => s.time)
  M.useMotion((s) => s.rev)
  if (p.kind === 'number') {
    const animated = channel ? M.isAnimated(layer, channel) : false
    const here = channel ? M.keyAt(layer, channel, time) : undefined
    const shown = animated && channel ? M.valueAt(layer, channel, time) : Number(value)
    const set = (v: number): void => {
      if (channel && (animated || (open && M.useMotion.getState().autoKey))) M.setValue(layer, channel, v)
      else onChange(v)
    }
    return (
      <div className="fx-param">
        <Slider
          block
          label={p.label}
          value={Number.isFinite(shown) ? shown : Number(p.def)}
          min={p.min ?? 0}
          max={p.max ?? 100}
          step={p.step ?? 1}
          unit={p.unit && p.unit !== 'frames' ? p.unit : ''}
          onChange={set}
          onCommit={() => {
            M.commit()
            onCommit()
          }}
        />
        {channel && open && (
          <button
            type="button"
            className="mo-diamond"
            data-state={here ? 'key' : animated ? 'animated' : 'none'}
            onClick={() => M.toggleKey(layer, channel)}
            {...tooltip(here ? 'Remove the keyframe at the playhead' : `Animate ${p.label.toLowerCase()}: add a keyframe at the playhead`, undefined, 'top')}
          />
        )}
      </div>
    )
  }
  if (p.kind === 'color') {
    const v = String(value || '')
    return (
      <label className="fx-color">
        <span>{p.label}</span>
        <span className="fx-color__swatch" data-empty={!v}>
          <input
            type="color"
            aria-label={p.label}
            value={/^#[0-9a-f]{6}/i.test(v) ? v.slice(0, 7) : '#ffffff'}
            onChange={(e) => onChange(e.target.value)}
            onBlur={onCommit}
          />
        </span>
        {p.key === 'color3' || p.key === 'color4' ? (
          v ? (
            <IconButton small label={`No ${p.label.toLowerCase()}`} onClick={() => { onChange(''); onCommit() }}>
              <X size={12} />
            </IconButton>
          ) : <span className="fx-color__none">None</span>
        ) : <span />}
      </label>
    )
  }
  if (p.kind === 'option') {
    return (
      <label className="mo-fx__select">
        <span>{p.label}</span>
        <Select label={p.label} small value={String(value)} options={p.options ?? []} onChange={(v) => { onChange(v); onCommit() }} />
      </label>
    )
  }
  if (p.kind === 'toggle') {
    return <Toggle label={p.label} checked={Number(value) >= 0.5} onChange={(v) => { onChange(v ? 1 : 0); onCommit() }} />
  }
  return (
    <label className="fx-text">
      <span>{p.label}</span>
      <input
        className="fx-text__input"
        defaultValue={String(value)}
        aria-label={p.label}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        }}
        onBlur={(e) => {
          if (e.target.value !== String(value)) {
            onChange(e.target.value)
            onCommit()
          }
        }}
      />
    </label>
  )
}

function FxCard({ layer, fx, index, count }: { layer: Layer; fx: LayerFx; index: number; count: number }): ReactNode {
  const def = fxDef(fx.type)
  const [open, setOpen] = useState(true)
  if (!def) return null
  return (
    <div className="mo-fx fx-card" data-on={fx.on}>
      <div className="mo-fx__head">
        <label className="toggle" {...tooltip(fx.on ? 'Turn this effect off' : 'Turn this effect on', undefined, 'top')}>
          <input type="checkbox" aria-label={`${def.label} on`} checked={fx.on} onChange={() => safe(() => F.toggleFx(layer, fx.id))} />
        </label>
        <button type="button" className="fx-card__name" onClick={() => setOpen((o) => !o)} {...tooltip(def.hint, undefined, 'top')}>
          {def.label}
        </button>
        <IconButton small label="Move up" disabled={index === 0} onClick={() => F.moveFx(layer, fx.id, -1)}>
          <ChevronUp size={13} />
        </IconButton>
        <IconButton small label="Move down" disabled={index === count - 1} onClick={() => F.moveFx(layer, fx.id, 1)}>
          <ChevronDown size={13} />
        </IconButton>
        <IconButton small label={`Remove ${def.label.toLowerCase()}`} onClick={() => F.removeFx(layer, fx.id)}>
          <X size={13} />
        </IconButton>
      </div>
      {open && fx.on && (
        <div className="mo-fx__params">
          {def.params.map((p) => (
            <ParamField
              key={p.key}
              p={p}
              layer={layer}
              value={fx.params[p.key] ?? p.def}
              channel={p.kind === 'number' ? fxKey(fx.id, p.key) : undefined}
              onChange={(v) => safe(() => F.updateFx(layer, fx.id, { [p.key]: v }, true))}
              onCommit={F.commitLook}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function AddEffect({ layer }: { layer: Layer }): ReactNode {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <button ref={anchor} type="button" className="btn mo-add" onClick={() => setOpen((o) => !o)}>
        <Plus size={14} />
        Add effect
      </button>
      {open && (
        <Popover anchor={anchor} onClose={() => setOpen(false)} width={340}>
          {FX_GROUPS.map((g) => (
            <div key={g} className="mo-presets">
              <div className="mo-presets__heading">{g}</div>
              <div className="mo-presets__list">
                {FX_DEFS.filter((d) => d.group === g).map((d) => (
                  <button
                    key={d.type}
                    type="button"
                    className="mo-chip"
                    onClick={() => {
                      safe(() => F.addFx(layer, d.type))
                      setOpen(false)
                    }}
                    {...tooltip(d.hint, undefined, 'top')}
                  >
                    {d.label}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </Popover>
      )}
    </>
  )
}

function Looks({ layer }: { layer: Layer }): ReactNode {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <button ref={anchor} type="button" className="btn mo-add" onClick={() => setOpen((o) => !o)}>
        <Sparkles size={14} />
        Looks
      </button>
      {open && (
        <Popover anchor={anchor} onClose={() => setOpen(false)} width={320}>
          <p className="mo-pop__lede">A look adds a ready-made stack of effects. Tune or remove any of them afterwards.</p>
          <div className="mo-presets__list">
            {FX_LOOKS.map((l) => (
              <button
                key={l.id}
                type="button"
                className="mo-chip"
                onClick={() => {
                  safe(() => F.applyLook(layer, l.id))
                  setOpen(false)
                }}
                {...tooltip(l.hint, undefined, 'top')}
              >
                {l.label}
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  )
}

function Masking({ layer }: { layer: Layer }): ReactNode {
  const index = editor.layers.indexOf(layer)
  const others = editor.layers.filter((l) => l !== layer)
  const matte = layer.matte
  return (
    <div className="mo-props fx-masking" role="group" aria-label="Masking">
      <div className="mo-props__heading">Masking</div>
      <Toggle
        label="Clip to layer below"
        checked={layer.clip}
        onChange={(v) => {
          if (v && index <= 0) ui().toast('There is no layer below to clip to.')
          else safe(() => F.setClip(layer, v))
        }}
      />
      <label className="mo-fx__select">
        <span {...tooltip('Show this layer only where another layer has pixels. That layer is hidden and can be animated (a track matte).', undefined, 'top')}>Track matte</span>
        <Select
          label="Track matte"
          small
          value={matte?.layer ?? ''}
          options={[{ value: '', label: 'None' }, ...others.map((l) => ({ value: l.id, label: l.name }))]}
          onChange={(id) => safe(() => F.setMatte(layer, id ? editor.layerById(id) ?? null : null, matte?.mode ?? 'alpha'))}
        />
      </label>
      {matte && (
        <label className="mo-fx__select">
          <span>Matte uses</span>
          <Select<MatteMode>
            label="Matte mode"
            small
            value={matte.mode}
            options={F.MATTE_MODES.map((m) => ({ value: m, label: MATTE_LABELS[m] }))}
            onChange={(mode) => safe(() => F.setMatte(layer, editor.layerById(matte.layer) ?? null, mode))}
          />
        </label>
      )}
    </div>
  )
}

function GeneratorSection({ layer }: { layer: Layer }): ReactNode {
  const gen = layer.generator!
  const def = genDef(gen.type)
  if (!def) return null
  return (
    <div className="mo-props fx-gen" role="group" aria-label="Generator">
      <div className="fx-gen__head">
        <Wand2 size={14} aria-hidden />
        <span className="fx-gen__title">{def.label}</span>
        <IconButton small label="Make 2D: keep this frame as ordinary pixels" onClick={() => F.bakeGenerator(layer)}>
          <ImageDown size={14} />
        </IconButton>
      </div>
      {gen.type === 'particles' && (
        <div className="mo-presets__list">
          {PARTICLE_STYLES.map((s) => (
            <button
              key={s}
              type="button"
              className="mo-chip"
              aria-pressed={gen.params.style === s}
              data-on={gen.params.style === s}
              onClick={() => safe(() => F.updateGenerator(layer, { style: s }))}
            >
              {s[0].toUpperCase() + s.slice(1)}
            </button>
          ))}
        </div>
      )}
      <div className="mo-fx__params">
        {def.params.filter((p) => p.key !== 'style').map((p) => (
          <ParamField
            key={`${p.key}-${String(gen.params.style ?? '')}`}
            p={p}
            layer={layer}
            value={gen.params[p.key] ?? p.def}
            onChange={(v) => safe(() => F.updateGenerator(layer, { [p.key]: v }, true))}
            onCommit={F.commitLook}
          />
        ))}
      </div>
      <p className="fx-hint">It animates on the timeline. Press Shift+Space to play.</p>
    </div>
  )
}

export function EffectsPanel(): ReactNode {
  useEditor('layers', 'history', 'motion')
  M.useMotion((s) => s.rev)
  const layer = editor.activeLayer
  if (!layer) return null
  return (
    <div className="fx-panel">
      <div className="fx-panel__layer" title={layer.name}>{layer.name}</div>
      {layer.generator && <GeneratorSection layer={layer} />}
      <div className="mo-panel__actions">
        <AddEffect layer={layer} />
        <Looks layer={layer} />
      </div>
      {layer.fx.length === 0 ? (
        <p className="fx-hint">
          Live effects stay editable and can be keyframed on the timeline: shadows and glows, strokes, gradient fills, shine sweeps, bloom, glitch, frosted glass and reveals.
        </p>
      ) : (
        <div className="mo-props" role="group" aria-label="Effects">
          {layer.fx.map((f, i) => (
            <FxCard key={f.id} layer={layer} fx={f} index={i} count={layer.fx.length} />
          ))}
        </div>
      )}
      <Masking layer={layer} />
      <div className="panel__footer fx-panel__footer">
        <button type="button" className="btn" onClick={() => ui().openDialog('add-generator')}>
          <Wand2 size={14} />
          Animated background
        </button>
        <span style={{ flex: 1 }} />
        <IconButton label="Remove every effect from this layer" disabled={!layer.fx.length} onClick={() => F.clearFx(layer)}>
          <Trash2 size={15} />
        </IconButton>
      </div>
    </div>
  )
}
