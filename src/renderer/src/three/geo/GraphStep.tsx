// A geometry step on the selected object: its graph's inputs as sliders, and
// the way into the node editor.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Workflow } from 'lucide-react'
import { ui } from '../../state/store'
import { Slider, Toggle } from '../../ui/kit'
import { whenAtRest } from '../../ui/rest'
import type { SceneLayer } from '../scene-layer'
import { sceneEdit, selectNode } from '../state'
import { makeReal } from './real'
import type { ModifierData, ObjectData } from '../types'
import { makeOwn } from './api'
import { patchStep, usersOf } from './edit'
import { countsLine, msLine } from './GeoEditor'
import { scrub, ValueField } from './Fields'
import type { GeoPort } from './graph'
import type { GeoResult } from './host'
import { LiveInput } from './live'
import { graphKey } from '../../motion/model'
import * as M from '../../motion/motion'
import { partsOf, withNumbers } from './refs'
import { openGeoEditor, useGeoEditor } from './open'
import { getGraph } from './store'

export function GraphStep({ scene, object, step }: { scene: SceneLayer; object: ObjectData; step: ModifierData }): ReactNode {
  const g = getGraph(step.graph), editing = useGeoEditor((s) => s.stepId === step.id && s.objectId === object.id)
  const [made, setMade] = useState<GeoResult | null>(null)
  useEffect(() => {
    const look = (): void => setMade(scene.graphState(object.id, step.id)?.result ?? null)
    look()
    const t = setInterval(look, 200)
    return () => clearInterval(t)
  }, [scene, object.id, step.id])
  if (!g) return <p className="three-mods__issue">The graph of this step is missing from the file.</p>
  const shared = usersOf(scene, step.graph!).length, b = step.base, s = object.size
  const sized = !!b && (Math.abs(b.w - s.w) > 0.5 || Math.abs(b.h - s.h) > 0.5 || Math.abs(b.d - s.d) > 0.5) && scene.graphReadsSelf(object.id, step.id)
  return (
    <div className="geo-step">
      {g.note && <p className="geo-step__note">{g.note}</p>}
      {g.inputs.filter((p) => p.kind !== 'geometry').map((p) => <InputField key={p.name} scene={scene} object={object} step={step} p={p} />)}
      <div className="geo-step__row">
        <button type="button" className="btn" aria-pressed={editing} onClick={() => openGeoEditor(object.id, step.id)}><Workflow size={13} /> Edit nodes</button>
        {shared > 1 && <button type="button" className="btn btn--ghost" title="Changing its nodes changes the other objects too, until it has a graph of its own" onClick={() => makeOwn(scene, object, step)}>Used {shared} times · make its own</button>}
        <button type="button" className="btn btn--ghost" title="Ends the graph: what it made becomes ordinary models to paint, sculpt and edit, one for each material" onClick={() => void makeReal(scene, object.id).then((r) => selectNode(r.id)).catch((err: Error) => ui().toast(err.message, 'error'))}>Turn into models</button>
      </div>
      {sized && (
        <button
          type="button"
          className="btn btn--ghost"
          title="The object was made bigger or smaller after the graph was put on, which stretched what it makes. This lets it work at the size the object has now."
          onClick={() => sceneEdit(scene, 'Work at this size', () => patchStep(scene, object.id, step.id, { base: { ...object.size } }))}
        >
          Work at this size
        </button>
      )}
      {made && <p className="geo-step__note">{countsLine(made.counts)} · {msLine(made.ms)}</p>}
    </div>
  )
}

function InputField({ scene, object, step, p }: { scene: SceneLayer; object: ObjectData; step: ModifierData; p: GeoPort }): ReactNode {
  const live = useMemo(() => new LiveInput(scene, object.id, step.id, p.name), [scene, object.id, step.id, p.name])
  const [drag, setDragState] = useState<{ v: unknown } | null>(null)
  // A slider keeps the callbacks it was pressed with, so what is going on is looked up here.
  const going = useRef<{ v: unknown } | null>(null)
  const setDrag = (d: { v: unknown } | null): void => {
    going.current = d
    setDragState(d)
  }
  // Keyframed, or being recorded: the slider moves the value at the playhead.
  const key = graphKey(object.id, step.id, p.name), layer = scene.layer, single = partsOf(p.kind) === 1
  const recording = M.useMotion((s) => s.open && s.autoKey)
  M.useMotion((s) => s.time)
  M.useMotion((s) => s.rev)
  const timed = single && (recording || M.isAnimated(layer, key))
  const now = timed ? withNumbers(p.kind, 0, M.valueAt(layer, key)) : (step.inputs?.[p.name] ?? p.default)
  const value = drag ? drag.v : now, label = p.label ?? p.name
  const run = (fn: () => void): void => {
    try {
      fn()
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    }
  }
  const asKey = (v: unknown): void => M.setValue(layer, key, Number(v) || 0)
  const on = timed ? {
    start: () => {},
    to: (v: unknown) => {
      setDrag({ v })
      asKey(v)
    },
    end: (v: unknown | null) => {
      setDrag(null)
      if (v !== null) asKey(v)
      M.commit()
    },
    set: (v: unknown) => {
      asKey(v ?? p.default)
      M.commit()
    }
  } : {
    start: () => live.start(),
    to: (v: unknown) => {
      setDrag({ v })
      live.to(v)
    },
    end: (v: unknown | null) => {
      setDrag(null)
      run(() => live.end(v))
    },
    set: (v: unknown) => run(() => live.set(v))
  }
  // The arrow keys move a slider without letting go of it: it is done when it rests.
  useEffect(() => {
    if (!drag) return
    return whenAtRest(() => going.current && on.end(going.current.v), 900)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag])
  const number = p.kind === 'float' || p.kind === 'int'
  if (number && p.min !== undefined && p.max !== undefined && p.max > p.min) {
    const span = p.max - p.min, step1 = p.kind === 'int' ? 1 : p.step ?? (span > 200 ? 1 : span > 20 ? 0.5 : span > 2 ? 0.05 : 0.01)
    return (
      <div title={p.note} onDoubleClick={(e) => (e.target as Element).classList.contains('slider__label') && step.inputs?.[p.name] !== undefined && on.set(undefined)}>
        <Slider
          block
          label={label}
          value={Number(value) || 0}
          min={p.min}
          max={p.max}
          step={step1}
          curve={p.min >= 0 && span > 300}
          onChange={(v) => {
            if (!going.current) on.start()
            on.to(Number(v.toFixed(5)))
          }}
          onCommit={() => going.current && on.end(going.current.v)}
        />
      </div>
    )
  }
  if (p.kind === 'bool') return <div title={p.note}><Toggle label={label} checked={!!value} onChange={on.set} /></div>
  return (
    <div className="geo-step__field" title={p.note}>
      <span className={number ? 'nodes__scrub' : undefined} onPointerDown={number ? (e) => scrub(e, Number(value) || 0, { ...p, whole: p.kind === 'int' }, on) : undefined}>{label}</span>
      <ValueField kind={p.kind} value={value} range={p} label={label} on={on} scene={scene} not={object.id} />
    </div>
  )
}
