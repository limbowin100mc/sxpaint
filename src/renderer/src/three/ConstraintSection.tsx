import { useRef, useState, type ReactNode } from 'react'
import { Eye, EyeOff, X } from 'lucide-react'
import { IconButton, Select, Slider } from '../ui/kit'
import { threeApi, type ConstraintSpec } from './api'
import { CONSTRAINT_KINDS, CONSTRAINT_LABELS, needsTarget } from './constraints'
import type { SceneLayer } from './scene-layer'
import { useThreeTool } from './state'
import type { AimAxis, ConstraintData, ConstraintKind } from './types'

const AIM_LABELS: { value: AimAxis; label: string }[] = [
  { value: '+z', label: 'Front' }, { value: '-z', label: 'Back' },
  { value: '+y', label: 'Top' }, { value: '-y', label: 'Bottom' },
  { value: '+x', label: 'Right side' }, { value: '-x', label: 'Left side' }
]

/** Objects and groups on the layer a constraint can follow, other than the owner. */
function targets(scene: SceneLayer, owner: string): { value: string; label: string }[] {
  return [
    ...scene.groups.filter((g) => g.id !== owner).map((g) => ({ value: g.id, label: `${g.name} (group)` })),
    ...scene.objects.filter((o) => o.id !== owner).map((o) => ({ value: o.id, label: o.name }))
  ]
}

function run(owner: string, req: Parameters<typeof threeApi.setConstraints>[1]): void {
  try {
    threeApi.setConstraints(owner, req)
  } catch (e) {
    console.warn(e)
  }
  useThreeTool.getState().bump()
}

function ConstraintRow({ scene, owner, c }: { scene: SceneLayer; owner: string; c: ConstraintData }): ReactNode {
  const [influence, setInfluence] = useState(c.influence ?? 1)
  const range0 = Math.round(Math.max(Math.abs(c.max?.y ?? 45), Math.abs(c.min?.y ?? -45)))
  const [range, setRange] = useState(range0)
  const latest = useRef({ influence, range })
  latest.current = { influence, range }
  const update = (patch: ConstraintSpec): void => run(owner, { update: [{ id: c.id, ...patch }] })
  const off = c.on === false
  return (
    <div className="three-constraint" data-off={off}>
      <div className="three-constraint__head">
        <span className="three-constraint__name">{CONSTRAINT_LABELS[c.kind]}</span>
        <IconButton small label={off ? 'Turn this constraint on' : 'Turn this constraint off'} onClick={() => update({ on: off })}>
          {off ? <EyeOff size={13} /> : <Eye size={13} />}
        </IconButton>
        <IconButton small label="Remove this constraint" onClick={() => run(owner, { remove: [c.id] })}>
          <X size={13} />
        </IconButton>
      </div>
      {needsTarget(c.kind) && (
        <Select label="Target" small value={c.target ?? ''} options={targets(scene, owner)} onChange={(target) => update({ target })} />
      )}
      {c.kind === 'track_to' && (
        <Select label="Side that faces it" small value={c.aim ?? '+z'} options={AIM_LABELS} onChange={(aim) => update({ aim })} />
      )}
      {(c.kind === 'copy_location' || c.kind === 'copy_rotation') && (
        <label className="three-constraint__check">
          <input type="checkbox" checked={!!c.offset} onChange={(e) => update({ offset: e.target.checked })} />
          Keep the gap (follow its movement)
        </label>
      )}
      {c.kind === 'limit_rotation' && (
        <Slider
          block
          label="Turn range"
          value={range}
          min={0}
          max={180}
          unit="°"
          onChange={setRange}
          onCommit={() => {
            const v = latest.current.range
            update({ min: { x: -v, y: -v, z: -v }, max: { x: v, y: v, z: v } })
          }}
        />
      )}
      <Slider
        block
        label="Influence"
        value={influence}
        min={0}
        max={1}
        step={0.01}
        scale={100}
        unit="%"
        onChange={setInfluence}
        onCommit={() => update({ influence: latest.current.influence })}
      />
    </div>
  )
}

/** Constraints of the selected object or group: aim at, copy, ride along, limits. */
export function ConstraintSection({ scene, owner, list }: { scene: SceneLayer; owner: string; list: ConstraintData[] | undefined }): ReactNode {
  useThreeTool((s) => s.version)
  const others = targets(scene, owner)
  const add = (kind: ConstraintKind): void => {
    if (needsTarget(kind) && !others.length) return
    const spec: ConstraintSpec = { kind }
    if (needsTarget(kind)) spec.target = others[0].value
    if (kind === 'limit_rotation') Object.assign(spec, { min: { x: -45, y: -45, z: -45 }, max: { x: 45, y: 45, z: 45 } })
    if (kind === 'limit_location') Object.assign(spec, { min: { z: -200 }, max: { z: 200 } })
    if (kind === 'copy_location' || kind === 'copy_rotation') spec.offset = true
    run(owner, { add: [spec] })
  }
  return (
    <div className="three-paint">
      <span className="three-section__subtitle">Constraints</span>
      {(list ?? []).map((c) => (
        <ConstraintRow key={`${c.id}:${c.influence ?? 1}`} scene={scene} owner={owner} c={c} />
      ))}
      <Select
        label="Add a constraint"
        small
        value={'' as string}
        options={[
          { value: '', label: 'Add a constraint…' },
          ...CONSTRAINT_KINDS.filter((k) => !needsTarget(k) || others.length).map((k) => ({ value: k, label: CONSTRAINT_LABELS[k] }))
        ]}
        onChange={(v) => v && add(v as ConstraintKind)}
      />
    </div>
  )
}
