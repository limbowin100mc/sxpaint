// The selected object's modifier stack: each step can be turned off, moved,
// tuned or removed, and new steps added. Sliders collapse into one undo step.

import type { ReactNode } from 'react'
import { ArrowDown, ArrowUp, Eye, EyeOff, Trash2 } from 'lucide-react'
import { ui } from '../state/store'
import { IconButton, Select, Slider } from '../ui/kit'
import { MODIFIER_KINDS, addModifier, removeModifier, updateModifier, type ModifierSpec } from './modeling'
import { GraphStep } from './geo/GraphStep'
import { graphSteps } from './geo/edit'
import { LIBRARY } from './geo/library'
import { openGeoEditor } from './geo/open'
import { getGraph } from './geo/store'
import type { SceneLayer } from './scene-layer'
import { useThreeTool } from './state'
import type { Axis, BooleanOp, ModifierData, ModifierKind, ObjectData } from './types'

const OPS: { value: BooleanOp; label: string }[] = [
  { value: 'difference', label: 'Cut away' },
  { value: 'union', label: 'Join' },
  { value: 'intersect', label: 'Keep overlap' }
]
const AXIS_SETS: { value: string; label: string }[] = [
  { value: 'x', label: 'Left–right' },
  { value: 'y', label: 'Top–bottom' },
  { value: 'z', label: 'Front–back' },
  { value: 'x,y', label: 'Left–right and top–bottom' },
  { value: 'x,y,z', label: 'All three' }
]
const ROUND = ['cylinder', 'tube', 'lathe', 'gear']

interface Edit {
  change: (mutate: (s: SceneLayer) => void) => void
  commit: () => void
}

function labelOf(scene: SceneLayer, m: ModifierData): string {
  const base = MODIFIER_KINDS.find((k) => k.id === m.kind)?.label ?? m.kind
  if (m.kind === 'nodes') return getGraph(m.graph)?.name ?? base
  if (m.kind !== 'boolean' && m.kind !== 'scatter') return base
  const other = m.object ? (scene.getObject(m.object)?.name ?? scene.getGroup(m.object)?.name ?? 'missing') : 'nothing'
  if (m.kind === 'scatter') return `Scatter on ${other}`
  return `${OPS.find((o) => o.value === (m.operation ?? 'difference'))!.label}: ${other}`
}

export function ModifierStack({ scene, object, edit }: { scene: SceneLayer; object: ObjectData; edit: Edit }): ReactNode {
  const list = object.modifiers ?? []
  // What stands in the way of raised detail is said beside its own controls (MaterialSection).
  const issues = scene.modifierIssues(object.id).filter((t) => !/^Raised detail/.test(t))
  const others = [
    ...scene.objects.filter((o) => o.id !== object.id).map((o) => ({ value: o.id, label: o.name })),
    ...scene.groups.filter((g) => !scene.descendants(g.id).includes(object.id)).map((g) => ({ value: g.id, label: `${g.name} (group)` }))
  ]
  const run = (fn: () => void): void => {
    try {
      fn()
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    }
    useThreeTool.getState().bump()
  }
  const add = (choice: string): void => {
    if (!choice) return
    const ready = choice.startsWith('ready:') ? choice.slice(6) : null
    const spec: ModifierSpec = choice === 'coin-edge' ? { recipe: 'coin-edge' } : ready ? { kind: 'nodes', ready } : { kind: choice as ModifierKind }
    if (choice === 'boolean' || choice === 'scatter') {
      // Boolean: the newest other object is usually the cutter just made. Scatter: the biggest one is usually the ground.
      const rest = scene.objects.filter((o) => o.id !== object.id)
      const pick = choice === 'boolean' ? rest[rest.length - 1] : [...rest].sort((a, b) => b.size.w * b.size.d - a.size.w * a.size.d)[0]
      if (!pick) {
        ui().toast(choice === 'boolean' ? 'Add the object to cut, join or overlap with first, then add the boolean.' : 'Add the surface to scatter on first, then add the scatter to the object to copy.', 'info')
        return
      }
      spec.object = pick.id
    }
    addModifier(scene, object, spec)
      .then(() => {
        // An empty graph is for making in the editor; a ready one starts with its sliders.
        const made = choice === 'nodes' && scene.getObject(object.id)
        if (made) openGeoEditor(object.id, graphSteps(made).at(-1)!.id)
      })
      .catch((err) => ui().toast((err as Error).message, 'error'))
      .finally(() => useThreeTool.getState().bump())
  }
  // A slider changes the stored step directly (its values are in range); the edit becomes one undo step when it settles.
  const tune = (id: string, patch: Partial<ModifierData>): void =>
    edit.change((s) => s.updateObject(object.id, { modifiers: (s.getObject(object.id)?.modifiers ?? []).map((m) => (m.id === id ? { ...m, ...patch } : m)) }))
  const move = (i: number, by: number): void => run(() => updateModifier(scene, object, list[i].id, { index: i + by }))

  return (
    <div className="three-mods">
      <div className="three-mods__head">
        <span className="field__label">Modifiers</span>
        <Select<string>
          label="Add modifier"
          small
          value=""
          onChange={add}
          options={[
            { value: '', label: 'Add…' },
            ...MODIFIER_KINDS.map((k) => ({ value: k.id, label: k.label })),
            ...LIBRARY.filter((r) => r.on).map((r) => ({ value: `ready:${r.id}`, label: `${r.label} (nodes)` })),
            ...(ROUND.includes(object.shape) ? [{ value: 'coin-edge', label: 'Coin edge (recipe)' }] : [])
          ]}
        />
      </div>
      {list.map((m, i) => (
        <div key={m.id} className="three-mod" data-off={m.enabled === false}>
          <div className="three-mod__row">
            <span className="three-mod__name">{labelOf(scene, m)}</span>
            <IconButton label="Move up" small disabled={i === 0} onClick={() => move(i, -1)}>
              <ArrowUp size={13} />
            </IconButton>
            <IconButton label="Move down" small disabled={i === list.length - 1} onClick={() => move(i, 1)}>
              <ArrowDown size={13} />
            </IconButton>
            <IconButton
              label={m.enabled === false ? 'Turn on' : 'Turn off'}
              small
              pressed={m.enabled === false}
              onClick={() => run(() => updateModifier(scene, object, m.id, { enabled: m.enabled === false }))}
            >
              {m.enabled === false ? <EyeOff size={13} /> : <Eye size={13} />}
            </IconButton>
            <IconButton label="Remove" small onClick={() => run(() => removeModifier(scene, object, m.id))}>
              <Trash2 size={13} />
            </IconButton>
          </div>
          {m.kind === 'nodes' && <GraphStep scene={scene} object={object} step={m} />}
          {m.kind === 'boolean' && (
            <div className="three-mod__fields">
              <Select<BooleanOp>
                label="Operation"
                small
                value={m.operation ?? 'difference'}
                options={OPS}
                onChange={(operation) => run(() => updateModifier(scene, object, m.id, { operation }))}
              />
              <Select<string>
                label="Object it uses"
                small
                value={m.object ?? ''}
                options={m.object && !others.some((o) => o.value === m.object) ? [{ value: m.object, label: 'missing' }, ...others] : others}
                onChange={(id) => run(() => updateModifier(scene, object, m.id, { object: id }))}
              />
            </div>
          )}
          {m.kind === 'scatter' && (
            <>
              <div className="three-mod__fields">
                <Select<string>
                  label="Surface"
                  small
                  value={m.object ?? ''}
                  options={m.object && !others.some((o) => o.value === m.object) ? [{ value: m.object, label: 'missing' }, ...others] : others}
                  onChange={(id) => run(() => updateModifier(scene, object, m.id, { object: id }))}
                />
                <Select<string>
                  label="Faces"
                  small
                  value={m.facing ?? 'all'}
                  options={[
                    { value: 'all', label: 'All faces' },
                    { value: 'up', label: 'Only faces pointing up' }
                  ]}
                  onChange={(facing) => run(() => updateModifier(scene, object, m.id, { facing: facing as 'all' | 'up' }))}
                />
              </div>
              <Slider block label="Copies" value={m.count ?? 60} min={1} max={2000} curve onChange={(count) => tune(m.id, { count })} onCommit={edit.commit} />
              <Slider block label="Smallest" value={Math.round((m.scale?.[0] ?? 0.7) * 100)} min={10} max={300} unit="%" onChange={(v) => tune(m.id, { scale: [v / 100, Math.max(v / 100, m.scale?.[1] ?? 1.3)] })} onCommit={edit.commit} />
              <Slider block label="Largest" value={Math.round((m.scale?.[1] ?? 1.3) * 100)} min={10} max={300} unit="%" onChange={(v) => tune(m.id, { scale: [Math.min(v / 100, m.scale?.[0] ?? 0.7), v / 100] })} onCommit={edit.commit} />
              <Slider block label="Random turn" value={m.turn ?? 360} min={0} max={360} unit="°" onChange={(turn) => tune(m.id, { turn })} onCommit={edit.commit} />
              <Slider block label="Seed" value={m.seed ?? 1} min={1} max={999} onChange={(seed) => tune(m.id, { seed })} onCommit={edit.commit} />
            </>
          )}
          {m.kind === 'array' && (
            <>
              <Slider block label="Copies" value={m.count ?? 3} min={2} max={240} curve onChange={(count) => tune(m.id, { count })} onCommit={edit.commit} />
              {(m.mode ?? 'linear') === 'linear' && (
                <Slider
                  block
                  label="Step"
                  value={Math.round(m.offset?.x ?? 0)}
                  min={-Math.round(object.size.w * 4)}
                  max={Math.round(object.size.w * 4)}
                  unit="px"
                  onChange={(x) => tune(m.id, { offset: { y: 0, z: 0, ...m.offset, x } })}
                  onCommit={edit.commit}
                />
              )}
              {m.mode === 'radial' && (
                <Slider block label="Angle" value={m.angle ?? 360} min={-360} max={360} unit="°" onChange={(angle) => tune(m.id, { angle: angle || 1 })} onCommit={edit.commit} />
              )}
            </>
          )}
          {m.kind === 'mirror' && (
            <div className="three-mod__fields">
              <Select<string>
                label="Mirror across"
                small
                value={(m.axes ?? ['x']).join(',')}
                options={AXIS_SETS}
                onChange={(v) => run(() => updateModifier(scene, object, m.id, { axes: v.split(',') as Axis[] }))}
              />
            </div>
          )}
          {m.kind === 'solidify' && (
            <Slider block label="Thickness" value={m.thickness ?? 4} min={0.5} max={Math.max(4, Math.round(Math.min(object.size.w, object.size.h) / 3))} step={0.5} unit="px" curve onChange={(thickness) => tune(m.id, { thickness })} onCommit={edit.commit} />
          )}
          {m.kind === 'subdivision' && (
            <Slider block label="Levels" value={m.levels ?? 2} min={1} max={4} onChange={(levels) => tune(m.id, { levels })} onCommit={edit.commit} />
          )}
          {m.kind === 'bevel' && (
            <Slider block label="Width" value={m.width ?? 4} min={0.5} max={Math.max(4, Math.round(Math.min(object.size.w, object.size.h, object.size.d) / 3))} step={0.5} unit="px" curve onChange={(width) => tune(m.id, { width })} onCommit={edit.commit} />
          )}
        </div>
      ))}
      {issues.map((text) => (
        <p key={text} className="three-mods__issue">
          {text}
        </p>
      ))}
    </div>
  )
}
