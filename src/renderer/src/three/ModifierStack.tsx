// The selected object's modifier stack: each step can be turned off, moved,
// tuned or removed, and new steps added. Sliders collapse into one undo step.

import type { ReactNode } from 'react'
import { ArrowDown, ArrowUp, Eye, EyeOff, Trash2 } from 'lucide-react'
import { ui } from '../state/store'
import { IconButton, Select, Slider } from '../ui/kit'
import { MODIFIER_KINDS, addModifier, removeModifier, updateModifier, type ModifierSpec } from './modeling'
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
  if (m.kind !== 'boolean') return base
  const other = m.object ? (scene.getObject(m.object)?.name ?? scene.getGroup(m.object)?.name ?? 'missing') : 'nothing'
  return `${OPS.find((o) => o.value === (m.operation ?? 'difference'))!.label}: ${other}`
}

export function ModifierStack({ scene, object, edit }: { scene: SceneLayer; object: ObjectData; edit: Edit }): ReactNode {
  const list = object.modifiers ?? []
  const issues = scene.modifierIssues(object.id)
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
    const spec: ModifierSpec = choice === 'coin-edge' ? { recipe: 'coin-edge' } : { kind: choice as ModifierKind }
    if (choice === 'boolean') {
      // The newest other object is usually the cutter just made.
      const last = [...scene.objects].reverse().find((o) => o.id !== object.id)
      if (!last) {
        ui().toast('Add the object to cut, join or overlap with first, then add the boolean.', 'info')
        return
      }
      spec.object = last.id
    }
    addModifier(scene, object, spec)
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
