import { useEffect, useRef, useState, type ReactNode } from 'react'
import { RotateCcw } from 'lucide-react'
import { ui } from '../state/store'
import { IconButton, Segmented, Select, Slider } from '../ui/kit'
import { characterCall, setSliders, type CharacterRequest } from './character-api'
import { BUILD_SLIDERS, FACE_SLIDERS } from './character-shape'
import { GARMENTS, garmentPlace, type GarmentKind } from './garment'
import { BEARD_STYLES, BROW_STYLES, HAIR_STYLES } from './hair-grow'
import { dropMesh } from './mesh-store'
import type { SceneLayer } from './scene-layer'
import { commitSceneEdit, sceneEdit, useThreeTool } from './state'
import type { GroupData, ObjectData } from './types'

type Tab = 'face' | 'build' | 'hair' | 'clothes'
const HAIR_PARTS = [
  { part: 'hair', label: 'Hair', styles: HAIR_STYLES }, { part: 'beard', label: 'Beard', styles: BEARD_STYLES }, { part: 'brows', label: 'Brows', styles: BROW_STYLES }
] as const

/** Above this a step of a drag is too slow to follow the pointer: the model changes when the slider is let go. */
const LIVE_MS = 140

/**
 * A rigged character's looks: sliders for face and build, hair grown in a
 * style, clothes made to measure. Sliders act live on light models and on
 * release on heavy ones; each change is one undo step.
 */
export function CharacterSection({ scene, rig }: { scene: SceneLayer; rig: GroupData }): ReactNode {
  useThreeTool((s) => s.version)
  const [tab, setTab] = useState<Tab>('face')
  const [busy, setBusy] = useState('')
  const [held, setHeld] = useState<Record<string, number> | null>(null)
  const drag = useRef<{ before: string; want: Record<string, number>; kind: 'build' | 'face'; passing: Set<string>; frame: number; took: number } | null>(null)
  const lastTook = useRef(0)
  useEffect(() => () => cancelAnimationFrame(drag.current?.frame ?? 0), [])

  const now = rig.character
  const parts = scene.descendants(rig.id).map((id) => scene.getObject(id)).filter((o): o is ObjectData => !!o)

  const put = (d: NonNullable<typeof drag.current>): void => {
    const c = scene.getGroup(rig.id)?.character
    const t = performance.now()
    setSliders(scene, rig.id, d.kind === 'build' ? d.want : (c?.build ?? {}), d.kind === 'face' ? d.want : (c?.face ?? {}), d.passing)
    scene.render()
    lastTook.current = performance.now() - t
  }
  const change = (kind: 'build' | 'face', key: string, v: number): void => {
    const d = (drag.current ??= { before: scene.snapshot(), want: { ...(now?.[kind] ?? {}) }, kind, passing: new Set(), frame: 0, took: 0 })
    d.want = { ...d.want, [key]: v }
    setHeld(d.want)
    if (d.frame || lastTook.current > LIVE_MS) return
    d.frame = requestAnimationFrame(() => {
      d.frame = 0
      if (drag.current === d) put(d)
    })
  }
  const done = (): void => {
    const d = drag.current
    if (!d) return
    cancelAnimationFrame(d.frame)
    drag.current = null
    put(d)
    // What is on the model now stays; only steps on the way go.
    const used = new Set(scene.objects.map((o) => o.mesh))
    for (const id of d.passing) if (!used.has(id)) dropMesh(id)
    setHeld(null)
    commitSceneEdit(scene, d.kind === 'face' ? 'Change face' : 'Change build', d.before)
  }
  /** Hair and clothes take a moment: say so first, then make them. */
  const run = (what: string, req: CharacterRequest): void => {
    if (busy) return
    setBusy(what)
    setTimeout(() => {
      try {
        characterCall({ id: rig.id, ...req })
      } catch (err) {
        ui().toast((err as Error).message, 'error')
      }
      setBusy('')
    }, 40)
  }

  const sliders = (kind: 'build' | 'face', names: Record<string, string>): ReactNode => {
    const values = held && drag.current?.kind === kind ? held : (now?.[kind] ?? {})
    return Object.entries(names).map(([key, label]) => (
      <Slider key={key} block label={label} value={values[key] ?? 0} min={-1} max={1} step={0.01} scale={100} onChange={(v) => change(kind, key, v)} onCommit={done} />
    ))
  }
  const madeAs = (what: string): ObjectData[] => parts.filter((o) => o.made === what)
  const paint = (o: ObjectData, color: string): void => {
    const before = scene.snapshot()
    scene.updateObject(o.id, { color })
    scene.render()
    commitSceneEdit(scene, `Color ${o.name}`, before)
  }
  const swatch = (o: ObjectData): ReactNode => <input type="color" className="three-char__swatch" value={o.color} aria-label={`${o.name} color`} onChange={(e) => paint(o, e.target.value)} />
  const set = tab === 'face' || tab === 'build' ? Object.keys(now?.[tab] ?? {}).length > 0 : false

  return (
    <div className="three-section">
      <div className="three-rig__head">
        <span className="three-section__title">Character</span>
        {busy && <span className="three-rig__count" role="status">{busy}</span>}
        {set && (
          <IconButton small label={tab === 'face' ? 'Put the face back as it came' : 'Put the build back as it came'} onClick={() => run('Putting back', { [tab]: Object.fromEntries(Object.keys(now?.[tab as 'face'] ?? {}).map((k) => [k, null])) })}>
            <RotateCcw size={13} />
          </IconButton>
        )}
      </div>
      <Segmented<Tab>
        ariaLabel="What to change"
        value={tab}
        options={[{ value: 'face', label: 'Face' }, { value: 'build', label: 'Build' }, { value: 'hair', label: 'Hair' }, { value: 'clothes', label: 'Clothes' }]}
        onChange={setTab}
      />
      {tab === 'face' && (now && !now.head ? <p className="three-note">No face was found. The rig needs a bone named head, and eyeballs named Eye L and Eye R.</p> : sliders('face', FACE_SLIDERS))}
      {tab === 'build' && sliders('build', BUILD_SLIDERS)}
      {tab === 'hair' &&
        HAIR_PARTS.map(({ part, label, styles }) => {
          const o = madeAs(part)[0]
          return (
            <div key={part} className="three-char__row">
              <Select
                small
                label={`${label} style`}
                value=""
                options={[{ value: '', label: o ? `Change ${label.toLowerCase()}…` : `${label}…` }, ...Object.entries(styles).map(([value, l]) => ({ value, label: l })), { value: 'none', label: 'None' }]}
                onChange={(v) => v && run(v === 'none' ? 'Taking off' : 'Growing', { [part]: v === 'none' ? null : { style: v, ...(o ? { color: o.color } : {}) } })}
              />
              {o && swatch(o)}
            </div>
          )
        })}
      {tab === 'clothes' && (
        <>
          {(['upper', 'lower', 'both'] as const).map((place) => (
            <div key={place} className="three-row-buttons three-row-buttons--wrap">
              {(Object.keys(GARMENTS) as GarmentKind[]).filter((k) => garmentPlace(k) === place).map((k) => (
                <button key={k} type="button" className="btn" disabled={!!busy} onClick={() => run('Sewing', { clothes: [{ kind: k }] })}>
                  {GARMENTS[k]}
                </button>
              ))}
            </div>
          ))}
          {parts.filter((o) => o.made === 'garment' || o.made === 'skin').map((o) => (
            <div key={o.id} className="three-char__row">
              <button type="button" className="three-char__name" aria-pressed={o.visible !== false} onClick={() => { sceneEdit(scene, o.visible === false ? `Show ${o.name}` : `Hide ${o.name}`, () => scene.updateObject(o.id, { visible: o.visible === false })); scene.render() }}>
                {o.name}
              </button>
              {swatch(o)}
            </div>
          ))}
        </>
      )}
    </div>
  )
}
