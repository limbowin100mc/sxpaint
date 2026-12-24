// The Motion panel in the dock: the active layer's properties at the playhead
// with keyframe diamonds (as in Figma's sidebar), its loops, and one-click
// animations.

import { useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Eraser, Plus, Route, Sparkles, X } from 'lucide-react'
import { editor } from '../engine/editor'
import type { Layer } from '../engine/layer'
import { useEditor } from '../hooks/useEditor'
import { graphChannels } from '../three/channels'
import { isSceneLayer } from '../three/scene-layer'
import { useThreeTool } from '../three/state'
import { IconButton, Popover, Select, Slider, Toggle, tooltip } from '../ui/kit'
import { PanelToggle, usePanelCollapsed } from '../ui/kit/PanelToggle'
import { easeLabel } from './easing'
import { checkExpr } from './expr'
import { EffectIcon, tipWith } from './icons'
import {
  CAM_DEFS, CAM_PROPS, EFFECTS, OBJ_DEFS, OBJ_PROPS, PROPS, SCENE_DEFS, SCENE_PROPS, effectDef, effectParam, formatChannel,
  objKey, sceneKey, type Effect
} from './model'
import * as M from './motion'
import './motion.css'
import { PRESETS } from './presets'
import { pivotOf } from './render'

function PropField({ layer, prop, label }: { layer: M.Owner; prop: string; label?: string }): ReactNode {
  const time = M.useMotion((s) => s.time)
  M.useMotion((s) => s.rev)
  const def = { ...M.channelInfo(layer, prop), ...(label ? { label } : {}) }
  const value = M.valueAt(layer, prop, time)
  const animated = M.isAnimated(layer, prop)
  const here = M.keyAt(layer, prop, time)
  const [text, setText] = useState<string | null>(null)
  const shown = +(value * def.display).toFixed(def.step * def.display < 1 ? 1 : 0)

  const scrub = (e: React.PointerEvent<HTMLSpanElement>): void => {
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    M.pause()
    const startX = e.clientX, start = value
    const perPx = def.unit === '%' ? (def.max - def.min > 3 ? 0.01 : 0.005) : def.step
    const move = (ev: PointerEvent): void => {
      const v = start + (ev.clientX - startX) * perPx * (ev.shiftKey ? 0.2 : 1)
      M.setValue(layer, prop, Math.round(v / def.step) * def.step)
    }
    const up = (): void => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      M.commit()
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }

  const commitText = (): void => {
    if (text === null) return
    const n = parseFloat(text)
    if (Number.isFinite(n)) {
      M.setValue(layer, prop, n / def.display)
      M.commit()
    }
    setText(null)
  }

  const state = here ? 'key' : animated ? 'animated' : 'none'
  const driven = !!(layer && M.driverOf(layer, prop))
  return (
    <div className="mo-prop" data-state={state} data-driven={driven} title={driven ? `Driven by an expression: ${M.driverOf(layer, prop)}` : undefined}>
      <span className="mo-prop__label" {...tipWith<HTMLSpanElement>(`Drag to change ${def.label.toLowerCase()}`, scrub)}>
        {def.label}
      </span>
      <input
        className="mo-prop__input num"
        aria-label={def.label}
        value={text ?? formatChannel(def, value)}
        onFocus={(e) => {
          setText(String(shown))
          requestAnimationFrame(() => e.target.select())
        }}
        onChange={(e) => setText(e.target.value)}
        onBlur={commitText}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          if (e.key === 'Escape') {
            setText(null)
            ;(e.target as HTMLInputElement).blur()
          }
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault()
            const d = (e.key === 'ArrowUp' ? 1 : -1) * def.step * (e.shiftKey ? 10 : 1)
            M.setValue(layer, prop, value + d)
            setText(null)
          }
        }}
      />
      <button
        type="button"
        className="mo-diamond"
        data-state={state}
        onClick={() => M.toggleKey(layer, prop)}
        {...tooltip(here ? 'Remove the keyframe at the playhead' : animated ? 'Add a keyframe at the playhead' : `Animate ${def.label.toLowerCase()}: add a keyframe at the playhead`, undefined, 'top')}
      />
    </div>
  )
}

function EffectCard({ layer, effect }: { layer: Layer; effect: Effect }): ReactNode {
  const def = effectDef(effect.type)
  if (!def) return null
  return (
    <div className="mo-fx" data-on={effect.on}>
      <div className="mo-fx__head">
        <EffectIcon type={effect.type} />
        <span className="mo-fx__name" {...tooltip(def.hint, undefined, 'top')}>{def.label}</span>
        <label className="toggle" {...tooltip(effect.on ? 'Turn this loop off' : 'Turn this loop on', undefined, 'top')}>
          <input type="checkbox" aria-label={`${def.label} on`} checked={effect.on} onChange={() => M.toggleEffect(layer, effect.id)} />
        </label>
        <IconButton small label={`Remove ${def.label.toLowerCase()}`} onClick={() => M.removeEffect(layer, effect.id)}>
          <X size={13} />
        </IconButton>
      </div>
      {effect.on && (
        <div className="mo-fx__params">
          {def.params.map((p) =>
            p.options ? (
              <label key={p.key} className="mo-fx__select">
                <span>{p.label}</span>
                <Select
                  label={p.label}
                  small
                  value={String(effectParam(effect, p.key))}
                  options={p.options}
                  onChange={(v) => {
                    M.updateEffect(layer, effect.id, { [p.key]: v })
                    M.commit()
                  }}
                />
              </label>
            ) : (
              <Slider
                key={p.key}
                block
                label={p.label}
                value={Number(effectParam(effect, p.key))}
                min={p.min}
                max={p.max}
                step={p.step}
                unit={p.unit ?? ''}
                onChange={(v) => M.updateEffect(layer, effect.id, { [p.key]: v })}
                onCommit={M.commit}
              />
            )
          )}
        </div>
      )}
    </div>
  )
}

function AddLoop({ layer }: { layer: Layer }): ReactNode {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const choices = EFFECTS.filter((e) => !e.only3d || layer.kind === '3d')
  return (
    <>
      <button ref={anchor} type="button" className="btn mo-add" onClick={() => setOpen((o) => !o)}>
        <Plus size={14} />
        Add loop
      </button>
      {open && (
        <Popover anchor={anchor} onClose={() => setOpen(false)} width={300}>
          <p className="mo-pop__lede">Loops run the whole timeline and end exactly where they began.</p>
          <div className="picker-grid mo-loops">
            {choices.map((e) => (
              <button
                key={e.type}
                type="button"
                className="picker-grid__item"
                onClick={() => {
                  M.addEffect(layer, e.type)
                  setOpen(false)
                }}
                {...tooltip(e.hint, undefined, 'top')}
              >
                <EffectIcon type={e.type} size={18} />
                {e.label}
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  )
}

const GROUP_LABELS = { in: 'Enter', out: 'Exit', emphasis: 'Emphasis' } as const

function AddAnimation({ layer }: { layer: Layer }): ReactNode {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <button ref={anchor} type="button" className="btn mo-add" onClick={() => setOpen((o) => !o)}>
        <Sparkles size={14} />
        Animate
      </button>
      {open && (
        <Popover anchor={anchor} onClose={() => setOpen(false)} width={320}>
          <p className="mo-pop__lede">Enter animations start at the playhead; exit animations end there. They add keyframes you can adjust.</p>
          {(['in', 'out', 'emphasis'] as const).map((g) => (
            <div key={g} className="mo-presets">
              <div className="mo-presets__heading">{GROUP_LABELS[g]}</div>
              <div className="mo-presets__list">
                {PRESETS.filter((p) => p.group === g).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="mo-chip"
                    onClick={() => {
                      M.openMotion()
                      M.applyPreset(layer, p.id)
                      setOpen(false)
                    }}
                  >
                    {p.label}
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

/** Collapsible group of fields; remembers whether it is open. */
function Group({ id, title, children, defaultOpen = false }: { id: string; title: string; children: ReactNode; defaultOpen?: boolean }): ReactNode {
  const [open, setOpen] = useState(() => openGroups[id] ?? defaultOpen)
  return (
    <div className="mo-props" role="group" aria-label={title}>
      <button
        type="button"
        className="mo-props__heading mo-group__toggle"
        aria-expanded={open}
        onClick={() => {
          openGroups[id] = !open
          setOpen(!open)
        }}
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {title}
      </button>
      {open && children}
    </div>
  )
}

const openGroups: Record<string, boolean> = {}

const PATH_EASES = ['linear', 'ease-in-out', 'ease-out', 'ease-in', 'ease-out-expo', 'ease-in-out-expo', 'spring-gentle', 'elastic-out', 'bounce-out']

function PathFields({ layer, objectId }: { layer: Layer; objectId?: string }): ReactNode {
  const drawing = M.useMotion((s) => s.drawingPath)
  const m = layer.motion
  const path = objectId ? m?.objPaths?.[objectId] : m?.path
  const dur = editor.motion.duration
  const isDrawing = !!drawing && drawing.layerId === layer.id && drawing.objectId === objectId
  return (
    <>
      <div className="mo-panel__actions">
        <button
          type="button"
          className="btn mo-add"
          aria-pressed={isDrawing}
          onClick={() => (isDrawing ? M.cancelPathDrawing() : M.startPathDrawing(layer, objectId))}
          {...tooltip('Click points on the canvas for the route; double-click or Enter to finish. A route that ends where it began loops.', undefined, 'top')}
        >
          <Route size={14} />
          {isDrawing ? 'Cancel' : path ? 'Redraw path' : 'Draw path'}
        </button>
        <button type="button" className="btn mo-add" disabled={!path} onClick={() => M.setPath(layer, null, objectId)}>
          <X size={14} />
          Remove path
        </button>
      </div>
      {path && (
        <div className="mo-fx__params">
          <Toggle label="Turn to face the direction of travel" checked={path.orient} onChange={(orient) => M.setPath(layer, { ...path, orient }, objectId, 'Motion path')} />
          <Slider
            block
            label="Laps per loop"
            value={path.cycles}
            min={0}
            max={12}
            step={1}
            onChange={(cycles) => M.updatePath(layer, { cycles }, objectId)}
            onCommit={M.commit}
          />
          {path.cycles === 0 && (
            <>
              <Slider block label="Starts at" value={path.start} min={0} max={dur} step={1 / editor.motion.fps} unit=" s" onChange={(start) => M.updatePath(layer, { start: Math.min(start, path.end - 0.05) }, objectId)} onCommit={M.commit} />
              <Slider block label="Arrives at" value={path.end} min={0} max={dur} step={1 / editor.motion.fps} unit=" s" onChange={(end) => M.updatePath(layer, { end: Math.max(end, path.start + 0.05) }, objectId)} onCommit={M.commit} />
              <label className="mo-fx__select">
                <span>Easing</span>
                <Select
                  label="Path easing"
                  small
                  value={PATH_EASES.includes(path.ease) ? path.ease : 'ease-in-out'}
                  options={PATH_EASES.map((e) => ({ value: e, label: easeLabel(e) }))}
                  onChange={(ease) => M.setPath(layer, { ...path, ease }, objectId, 'Motion path easing')}
                />
              </label>
            </>
          )}
        </div>
      )}
    </>
  )
}

function PivotFields({ layer }: { layer: Layer }): ReactNode {
  const pivot = layer.motion?.pivot
  const auto = pivotOf(layer)
  const field = (axis: 'x' | 'y'): ReactNode => (
    <label className="mo-prop">
      <span className="mo-prop__label" style={{ cursor: 'default' }}>Pivot {axis.toUpperCase()}</span>
      <input
        className="mo-prop__input num"
        aria-label={`Pivot ${axis}`}
        key={`${axis}-${pivot?.[axis] ?? 'auto'}`}
        defaultValue={pivot ? String(Math.round(pivot[axis])) : `${Math.round(auto[axis])}`}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        }}
        onBlur={(e) => {
          const n = parseFloat(e.target.value)
          if (!Number.isFinite(n) || (pivot && Math.abs(n - pivot[axis]) < 1e-6)) return
          const base = pivot ?? auto
          M.setPivot(layer, { ...base, [axis]: n })
        }}
      />
      <span />
    </label>
  )
  return (
    <>
      {field('x')}
      {field('y')}
      <div className="mo-panel__actions">
        <button type="button" className="btn mo-add" disabled={!pivot} onClick={() => M.setPivot(layer, null)}>
          Center of artwork
        </button>
        <span className="fx-hint" style={{ alignSelf: 'center' }}>{pivot ? 'Fixed pivot' : 'Pivot follows the artwork'}</span>
      </div>
      <Slider
        block
        label="Parallax"
        value={layer.motion?.parallax ?? 1}
        min={-1}
        max={3}
        step={0.05}
        onChange={(v) => M.setParallax(layer, v, true)}
        onCommit={M.commit}
      />
    </>
  )
}

function ObjectFields({ layer }: { layer: Layer }): ReactNode {
  const selected = useThreeTool((s) => s.selectedId)
  useThreeTool((s) => s.version)
  const scene = isSceneLayer(layer.scene) ? layer.scene : null
  const obj = selected && scene?.getObject(selected) ? scene.getObject(selected)! : null
  return (
    <>
      {obj ? (
        <>
          <div className="mo-props__sub">{obj.name}</div>
          {OBJ_PROPS.map((p) => (
            <PropField key={p} layer={layer} prop={objKey(obj.id, p)} label={OBJ_DEFS[p].label} />
          ))}
          {graphChannels(obj).length > 0 && <div className="mo-props__sub">Geometry nodes</div>}
          {graphChannels(obj).map((c) => (
            <PropField key={c.key} layer={layer} prop={c.key} label={c.label} />
          ))}
          <PathFields layer={layer} objectId={obj.id} />
        </>
      ) : (
        <p className="fx-hint">Select an object with the 3D tool to key its position, turn, scale and opacity.</p>
      )}
      <div className="mo-props__sub">Lights and camera</div>
      {SCENE_PROPS.map((p) => (
        <PropField key={p} layer={layer} prop={sceneKey(p)} label={SCENE_DEFS[p].label} />
      ))}
    </>
  )
}

/** Every channel of the layer a driver can drive, with its label. */
function driverChannels(layer: Layer, objectId: string | null): { value: string; label: string }[] {
  const out = PROPS.map((p) => ({ value: p.id as string, label: p.label }))
  if (layer.kind === '3d') {
    if (objectId) for (const p of OBJ_PROPS) out.push({ value: objKey(objectId, p), label: M.channelInfo(layer, objKey(objectId, p)).label })
    const o = objectId && isSceneLayer(layer.scene) ? layer.scene.getObject(objectId) : null
    if (o) for (const c of graphChannels(o)) out.push({ value: c.key, label: M.channelInfo(layer, c.key).label })
    for (const p of SCENE_PROPS) out.push({ value: sceneKey(p), label: SCENE_DEFS[p].label })
  }
  return out
}

function DriverRow({ layer, channel, src }: { layer: Layer; channel: string; src: string }): ReactNode {
  const [text, setText] = useState(src)
  const error = text.trim() ? checkExpr(text) : null
  const save = (): void => {
    if (!text.trim()) M.setDriver(layer, channel, null)
    else if (!error && text !== src) M.setDriver(layer, channel, text)
  }
  return (
    <div className="mo-driver">
      <div className="mo-driver__head">
        <span className="mo-driver__name">{M.channelInfo(layer, channel).label}</span>
        <IconButton small label="Remove this driver" onClick={() => M.setDriver(layer, channel, null)}>
          <X size={13} />
        </IconButton>
      </div>
      <input
        className="mo-driver__expr"
        aria-label={`Expression for ${M.channelInfo(layer, channel).label}`}
        aria-invalid={!!error}
        spellCheck={false}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          if (e.key === 'Escape') setText(src)
        }}
      />
      {error && <span className="mo-driver__error">{error}</span>}
    </div>
  )
}

function DriverFields({ layer }: { layer: Layer }): ReactNode {
  const selected = useThreeTool((s) => s.selectedId)
  const drivers = layer.motion?.drivers ?? {}
  const scene = isSceneLayer(layer.scene) ? layer.scene : null
  const objectId = selected && scene?.getObject(selected) ? selected : null
  const free = driverChannels(layer, objectId).filter((c) => !(c.value in drivers))
  return (
    <>
      <p className="fx-hint">
        A driver computes a value every frame. Use t (seconds), frame, value (the keyed value), beat and beat_phase, sin, noise,
        wiggle(freq, amount), and ch('x') for another channel. Example: value + wiggle(2, 8)
      </p>
      {Object.entries(drivers).map(([k, src]) => (
        <DriverRow key={`${k}:${src}`} layer={layer} channel={k} src={src} />
      ))}
      <Select
        label="Add a driver"
        small
        value=""
        options={[{ value: '', label: 'Add a driver…' }, ...free]}
        onChange={(v) => {
          if (!v) return
          const seed = v.startsWith('scene:') || v.includes('rotation') ? 'value + t * 45' : 'value + sin(t * 2 * pi) * 10'
          M.setDriver(layer, v, seed)
        }}
      />
    </>
  )
}

function CameraFields(): ReactNode {
  return (
    <>
      <p className="fx-hint">Pans, zooms and turns the whole picture. Each layer's Parallax sets how much it follows (0 stays put, like a title).</p>
      {CAM_PROPS.map((p) => (
        <PropField key={p} layer={null} prop={p} label={CAM_DEFS[p].label.replace('Camera ', '').replace(/^./, (c) => c.toUpperCase())} />
      ))}
      <div className="mo-panel__actions">
        <button type="button" className="btn mo-add" disabled={!editor.motion.camera} onClick={M.clearCamera}>
          <Eraser size={14} />
          Reset camera
        </button>
      </div>
    </>
  )
}

export function MotionPanel(): ReactNode {
  useEditor('layers', 'motion', 'history')
  M.useMotion((s) => s.rev)
  const collapsed = usePanelCollapsed('motion')
  const layer = editor.activeLayer
  if (!layer) return null
  const m = layer.motion
  const groups = ['Transform', 'Look'] as const

  return (
    <section className="panel" aria-label="Motion">
      <div className="panel__header">
        <PanelToggle id="motion" title="Motion" />
        <span className="mo-panel__layer" title={layer.name}>{layer.name}</span>
      </div>
      {!collapsed && (
        <div className="panel__body mo-panel">
          <div className="mo-panel__actions">
            <AddAnimation layer={layer} />
            <AddLoop layer={layer} />
          </div>
          {groups.map((g) => (
            <Group key={g} id={g} title={g} defaultOpen>
              {PROPS.filter((p) => p.group === g).map((p) => (
                <PropField key={p.id} layer={layer} prop={p.id} />
              ))}
            </Group>
          ))}
          {layer.kind === '3d' && (
            <Group id="3d" title="3D objects, lights and camera" defaultOpen>
              <ObjectFields layer={layer} />
            </Group>
          )}
          <Group id="drivers" title={m?.drivers ? `Drivers (${Object.keys(m.drivers).length})` : 'Drivers'}>
            <DriverFields layer={layer} />
          </Group>
          <Group id="path" title={m?.path ? 'Motion path (on)' : 'Motion path'}>
            <PathFields layer={layer} />
          </Group>
          <Group id="pivot" title="Pivot and parallax">
            <PivotFields layer={layer} />
          </Group>
          <Group id="camera" title={editor.motion.camera ? 'Camera (animated)' : 'Camera'}>
            <CameraFields />
          </Group>
          {m && m.effects.length > 0 && (
            <div className="mo-props" role="group" aria-label="Loops">
              <div className="mo-props__heading">Loops</div>
              {m.effects.map((e) => (
                <EffectCard key={e.id} layer={layer} effect={e} />
              ))}
            </div>
          )}
          <div className="mo-panel__footer">
            <Toggle label="Tile edges" checked={!!m?.tile} onChange={(v) => M.setTile(layer, v)} />
            <span style={{ flex: 1 }} />
            <IconButton label="Clear this layer's animation" disabled={!m} onClick={() => M.clearLayer(layer)}>
              <Eraser size={15} />
            </IconButton>
          </div>
        </div>
      )}
    </section>
  )
}
