import { useState, type ReactNode } from 'react'
import { Slider, Select } from '../ui/kit'
import { ui } from '../state/store'
import { editor } from '../engine/editor'
import { bodyApi, openPanel, type InspectKind, type SideName } from './body-tools'
import type { SceneLayer } from './scene-layer'
import { selectedNodeIds, useThreeTool } from './state'
import type { GroupData, ObjectData } from './types'

const SIDES: { value: SideName; label: string }[] = [
  { value: 'front', label: 'Front' }, { value: 'back', label: 'Back' }, { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' }, { value: 'top', label: 'Top' }, { value: 'bottom', label: 'Bottom' }
]

const CHECKS: { value: InspectKind | ''; label: string }[] = [
  { value: '', label: 'Off' },
  { value: 'zebra', label: 'Stripes' },
  { value: 'curvature', label: 'Curvature' },
  { value: 'bumps', label: 'Bumps' }
]

const say = (err: unknown): void => ui().toast(err instanceof Error ? err.message : String(err), 'error')

/** How far a hinged panel stands open. */
export function HingeSlider({ scene, group, change, commit }: { scene: SceneLayer; group: GroupData; change: (fn: () => void) => void; commit: () => void }): ReactNode {
  if (!group.hinge) return null
  const { axis, open } = group.hinge
  return (
    <Slider block label="Open" value={Math.max(0, Math.min(1, group.rotation[axis] / (open || 1)))} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(v) => change(() => openPanel(scene, group.id, v))} onCommit={commit} />
  )
}

/** Surfaces through curves, panels cut out of a body, and the reflection check. */
export function BodySection({ scene, object }: { scene: SceneLayer; object: ObjectData }): ReactNode {
  const inspect = useThreeTool((s) => s.inspect)
  const set = useThreeTool((s) => s.set)
  useThreeTool((s) => s.version)
  const [from, setFrom] = useState<SideName>('front')
  const [hinge, setHinge] = useState<SideName | ''>('left')
  const [gap, setGap] = useState(2)
  const [note, setNote] = useState('')
  const picked = selectedNodeIds().map((id) => scene.getObject(id)).filter((o): o is ObjectData => !!o)
  const curves = picked.filter((o) => o.shape === 'sweep' && o.path?.length)
  const outline = picked.length === 2 ? picked.find((o) => o.points?.length) : undefined
  const body = outline && picked.find((o) => o !== outline)

  const surface = (): void => {
    try {
      setNote('')
      bodyApi.surfaceFromObjects(scene, curves.map((o) => o.id))
    } catch (err) {
      say(err)
    }
  }
  const cut = (): void => {
    if (!body || !outline) return
    try {
      const r = bodyApi.cutPanel(body.id, { outlineObject: outline.id, from, gap, ...(hinge ? { hinge } : {}) })
      setNote(r.notes.join(' '))
    } catch (err) {
      say(err)
    }
  }
  const check = (): void => {
    try {
      const r = bodyApi.checkSurface([object.id]).objects[0]
      setNote(r.bumps ? `${r.bumps} bumpy place${r.bumps === 1 ? '' : 's'}, worst ${r.worst_degrees.toFixed(1)}°.` : `No bumps. The surface is within ${r.worst_degrees.toFixed(2)}° of smooth.`)
      set({ inspect: 'bumps' })
      editor.invalidateOverlay()
    } catch (err) {
      say(err)
    }
  }

  return (
    <div className="three-paint">
      <span className="three-section__subtitle">Body</span>
      {object.loft && <span className="three-note">{`Surface through ${object.loft.curves.length} curves${object.loft.cuts?.length ? `, ${object.loft.cuts.length} opening${object.loft.cuts.length === 1 ? '' : 's'}` : ''}`}</span>}
      <div className="three-row-buttons three-row-buttons--wrap">
        <button type="button" className="btn" disabled={curves.length < 2} title="A smooth surface through the selected curves (Shift-click them in order). Draw them with a sweep along a path." onClick={surface}>
          Surface through curves
        </button>
        <button type="button" className="btn" title="Look for bumps that would show in reflections" onClick={check}>Check for bumps</button>
      </div>
      <label className="field">
        <span className="field__label">Show</span>
        <Select<InspectKind | ''>
          label="Surface check shown over the view"
          value={inspect ?? ''}
          options={CHECKS}
          onChange={(v) => {
            set({ inspect: v || null })
            editor.invalidateOverlay()
          }}
        />
      </label>
      {outline && body && (
        <>
          <label className="field">
            <span className="field__label">Seen from</span>
            <Select<SideName> label="Side the panel is seen from" value={from} options={SIDES} onChange={setFrom} />
          </label>
          <label className="field">
            <span className="field__label">Hinge</span>
            <Select<SideName | ''> label="Side the hinge is on" value={hinge} options={[{ value: '', label: 'None' }, ...SIDES]} onChange={setHinge} />
          </label>
          <Slider label="Gap" value={gap} min={0.2} max={20} step={0.1} curve unit=" px" onChange={setGap} />
          <div className="three-row-buttons">
            <button type="button" className="btn" title={`Cuts ${outline.name}'s outline out of ${body.name}`} onClick={cut}>Cut panel</button>
          </div>
        </>
      )}
      {!outline && <span className="three-note">To cut a door or hood, select the body and a drawn outline together.</span>}
      {note && <span className="three-note" aria-live="polite">{note}</span>}
    </div>
  )
}
