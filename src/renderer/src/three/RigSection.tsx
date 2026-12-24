import { useRef, type ReactNode } from 'react'
import { Bone, Eye, EyeOff, RotateCcw } from 'lucide-react'
import { objKey, type ObjProp } from '../motion/model'
import * as M from '../motion/motion'
import { IconButton, Select, Slider, tooltip } from '../ui/kit'
import { bonePose, boneValue } from './channels'
import type { SceneLayer } from './scene-layer'
import { commitSceneEdit, sceneEdit, useThreeTool } from './state'
import type { GroupData } from './types'

const PROPS: { prop: ObjProp; label: string; min: number; max: number; unit: string; step: number }[] = [
  { prop: 'rotation_x', label: 'Turn X', min: -180, max: 180, unit: '°', step: 1 },
  { prop: 'rotation_y', label: 'Turn Y', min: -180, max: 180, unit: '°', step: 1 },
  { prop: 'rotation_z', label: 'Turn Z', min: -180, max: 180, unit: '°', step: 1 },
  { prop: 'x', label: 'Move X', min: -500, max: 500, unit: 'px', step: 1 },
  { prop: 'y', label: 'Move Y', min: -500, max: 500, unit: 'px', step: 1 },
  { prop: 'scale', label: 'Scale', min: 0.1, max: 3, unit: '×', step: 0.01 }
]

/**
 * A rig's bones: pick one (as Pose mode does), turn and move it with
 * sliders, and key each value with its diamond. Unanimated values change the
 * resting pose; animated ones (or any, with Auto-key on) key at the playhead.
 */
export function RigSection({ scene, rig }: { scene: SceneLayer; rig: GroupData }): ReactNode {
  const poseBone = useThreeTool((s) => s.poseBone)
  const mode = useThreeTool((s) => s.mode)
  const set = useThreeTool((s) => s.set)
  useThreeTool((s) => s.version)
  M.useMotion((s) => s.time)
  M.useMotion((s) => s.rev)
  const autoKey = M.useMotion((s) => s.autoKey)
  const open = M.useMotion((s) => s.open)
  const pending = useRef<string | null>(null)
  const bones = rig.bones ?? []
  if (!bones.length) return null
  const layer = scene.layer
  const bone = bones.find((b) => b.id === poseBone) ?? null

  const keyed = (prop: ObjProp): boolean => !!bone && (M.isAnimated(layer, objKey(bone.id, prop)) || (autoKey && open))
  const value = (prop: ObjProp): number => (bone ? (M.isAnimated(layer, objKey(bone.id, prop)) ? M.valueAt(layer, objKey(bone.id, prop)) : boneValue(bone, prop)) : 0)
  const change = (prop: ObjProp, v: number): void => {
    if (!bone) return
    if (keyed(prop)) {
      M.setValue(layer, objKey(bone.id, prop), v)
      return
    }
    // The resting pose: live while dragging, one undo step when let go.
    pending.current ??= scene.snapshot()
    const now = scene.getBone(bone.id)?.bone
    const pose = now && bonePose(now, prop, v)
    if (pose) {
      scene.updateBone(bone.id, { pose })
      scene.render()
    }
  }
  const done = (): void => {
    if (pending.current) {
      commitSceneEdit(scene, 'Pose bone', pending.current)
      pending.current = null
    } else M.commit()
  }

  return (
    <div className="three-section">
      <div className="three-rig__head">
        <span className="three-section__title">Rig · {rig.name}</span>
        <span className="three-rig__count">{bones.length} bones</span>
        <IconButton
          small
          label={rig.showBones ? 'Hide the bones outside Pose mode' : 'Show the bones outside Pose mode'}
          pressed={!!rig.showBones}
          onClick={() => sceneEdit(scene, rig.showBones ? 'Hide bones' : 'Show bones', () => scene.updateGroup(rig.id, { showBones: !rig.showBones }))}
        >
          {rig.showBones ? <Eye size={13} /> : <EyeOff size={13} />}
        </IconButton>
        <IconButton small label="Pose mode: click and drag bones" pressed={mode === 'pose'} onClick={() => set({ mode: mode === 'pose' ? 'select' : 'pose' })}>
          <Bone size={13} />
        </IconButton>
      </div>
      <Select
        label="Bone"
        small
        value={bone?.id ?? ''}
        options={[{ value: '', label: 'Pick a bone…' }, ...bones.map((b) => ({ value: b.id, label: b.deform === false ? `${b.name} (control)` : b.name }))]}
        onChange={(v) => set({ poseBone: v || null })}
      />
      {bone && (
        <>
          {PROPS.map((p) => {
            const key = objKey(bone.id, p.prop)
            const animated = M.isAnimated(layer, key)
            const here = animated && M.keyAt(layer, key) !== undefined
            return (
              <div key={p.prop} className="three-shapekey">
                <Slider block label={p.label} value={value(p.prop)} min={p.min} max={p.max} step={p.step} unit={p.unit} onChange={(v) => change(p.prop, v)} onCommit={done} />
                <button
                  type="button"
                  className="mo-diamond"
                  data-state={here ? 'key' : animated ? 'animated' : 'none'}
                  onClick={() => M.toggleKey(layer, key)}
                  {...tooltip(here ? 'Remove the keyframe at the playhead' : `Key ${bone.name} ${p.label.toLowerCase()} at the playhead`, undefined, 'top')}
                />
              </div>
            )
          })}
          <IconButton
            small
            label={`Put ${bone.name} back at rest`}
            onClick={() => {
              sceneEdit(scene, 'Reset bone', () => scene.updateBone(bone.id, { pose: undefined }))
              scene.render()
            }}
          >
            <RotateCcw size={13} />
          </IconButton>
        </>
      )}
    </div>
  )
}
