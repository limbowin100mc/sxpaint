import { useEffect, useReducer, useState, type ReactNode } from 'react'
import { ImageUp, Plus, Save, Shuffle, Trash2 } from 'lucide-react'
import { IconButton, Select, Slider, Toggle } from '../ui/kit'
import { materialLibrary, threeApi } from './api'
import { displacementAt, rebaseGlass, resolveMaterial, type LibraryMaterial } from './materials'
import type { SceneLayer } from './scene-layer'
import { sceneEdit } from './state'
import { openNodeEditor } from './NodeEditor'
import { describeMaterial } from './describe'
import { CRAFT_KINDS, craftNumbers, isWeave } from './craft'
import { METAL_FINISHES, METALS, metalFromWords, type MetalFinish } from './metals'
import { decodeImage } from '../engine/io'
import {
  TEXTURE_CHANNELS, TEXTURE_KINDS,
  type CraftData, type CraftKind, type DisplacementData, type MaterialData, type ObjectData, type RenderSettings, type TextureChannel, type TextureKind, type TextureLayer
} from './types'

interface Edit {
  change: (mutate: (s: SceneLayer) => void) => void
  commit: () => void
}

/** A slider for one physical setting, 0 to 1 unless given. */
interface Field {
  key: keyof MaterialData
  label: string
  min?: number
  max?: number
  step?: number
  percent?: boolean
  /** Shown only when this says so. */
  when?: (m: Required<Pick<MaterialData, 'transmission' | 'clearcoat' | 'sheen' | 'iridescence' | 'anisotropy' | 'subsurface'>>) => boolean
}

const FIELDS: Field[] = [
  { key: 'roughness', label: 'Roughness', percent: true },
  { key: 'metalness', label: 'Metal', percent: true },
  { key: 'clearcoat', label: 'Clear coat', percent: true },
  { key: 'clearcoatRoughness', label: 'Coat roughness', percent: true, when: (m) => m.clearcoat > 0 },
  { key: 'transmission', label: 'See-through', percent: true },
  { key: 'ior', label: 'Refraction (IOR)', min: 1, max: 2.33, step: 0.01, when: (m) => m.transmission > 0 },
  { key: 'thickness', label: 'Thickness', min: 0, max: 400, step: 1, when: (m) => m.transmission > 0 },
  { key: 'subsurface', label: 'Subsurface', percent: true },
  { key: 'subsurfaceRadius', label: 'Scatter distance', min: 0.5, max: 120, step: 0.5, when: (m) => m.subsurface > 0 },
  { key: 'sheen', label: 'Sheen', percent: true },
  { key: 'iridescence', label: 'Rainbow film', percent: true },
  { key: 'anisotropy', label: 'Stretched shine', percent: true },
  { key: 'anisotropyRotation', label: 'Shine direction', min: 0, max: 180, step: 1, when: (m) => m.anisotropy > 0 }
]

/**
 * The selected object's physical material: pick one from the library, tune
 * its settings, stack procedural textures, and save it for later.
 */
export function MaterialSection({ scene, object, edit }: { scene: SceneLayer; object: ObjectData; edit: Edit }): ReactNode {
  const [library, setLibrary] = useState<LibraryMaterial[]>([])
  const [reload, bump] = useReducer((n: number) => n + 1, 0)
  const [name, setName] = useState('')
  const [note, setNote] = useState('')
  const [words, setWords] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    void materialLibrary().then((l) => live && setLibrary(l))
    return () => {
      live = false
    }
  }, [reload])

  // Thickness shows, and is set, in pixels at the object's size now (glass follows scale).
  const size = scene.glassSizeOf(object.id)
  const p = resolveMaterial(object, size)
  const own = object.material ?? {}
  const setMaterial = (patch: Partial<MaterialData>): void => {
    const next: MaterialData = rebaseGlass({ ...rebaseGlass(own, size), ...patch }, size)
    edit.change((s) => s.updateObject(object.id, { material: next }))
  }
  const textures = own.textures ?? []
  const setTextures = (list: TextureLayer[], label: string): void => {
    const next: MaterialData = { ...own, textures: list.length ? list : undefined }
    sceneEdit(scene, label, () => scene.updateObject(object.id, { material: next }))
  }
  const editTexture = (i: number, patch: Partial<TextureLayer>): void => {
    const list = textures.map((t, k) => (k === i ? { ...t, ...patch } : t))
    edit.change((s) => s.updateObject(object.id, { material: { ...own, textures: list } }))
  }
  const shown = { transmission: p.transmission, clearcoat: p.clearcoat, sheen: p.sheen, iridescence: p.iridescence, anisotropy: p.anisotropy, subsurface: p.subsurface }

  const apply = (id: string): void => {
    if (!id) return
    void threeApi.setMaterial([object.id], { preset: id, merge: false }).catch((e: Error) => setNote(e.message))
  }
  // Words, and a photo: the words set the rest of the look (metal, gloss) when both are given.
  const describe = (): void => {
    const text = words.trim()
    if (!text) return
    const ignored = metalFromWords(text)?.finish ? [] : describeMaterial(text, library).ignored
    void threeApi
      .setMaterial([object.id], { describe: text, merge: false })
      .then(() => setNote(ignored.length ? `Didn’t know: ${ignored.join(', ')}.` : ''))
      .catch((e: Error) => setNote(e.message))
  }
  const fromPhoto = async (): Promise<void> => {
    const file = await window.sxpaint?.openFile([{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp'] }])
    if (!file) return
    setBusy(true)
    try {
      const canvas = await decodeImage(file.data)
      const text = words.trim()
      await threeApi.setMaterial([object.id], { ...(text ? { describe: text } : {}), photo: { canvas }, merge: !text })
      setNote('Made from the photo. Edit nodes to change how often it repeats.')
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const save = (): void => {
    const label = name.trim()
    if (!label) return
    void threeApi
      .saveMaterial(label, { id: object.id })
      .then((m) => {
        setNote(`Saved as "${m.label}".`)
        setName('')
        bump()
      })
      .catch((e: Error) => setNote(e.message))
  }

  return (
    <div className="three-material">
      <span className="three-section__subtitle">Material</span>
      <Select<string>
        label="Apply a material"
        value=""
        onChange={apply}
        options={[
          { value: '', label: 'Apply a material…' },
          ...library.filter((m) => !m.builtIn || !METALS.some((x) => x.id === m.id)).map((m) => ({ value: m.id, label: m.builtIn ? m.label : `${m.label} (saved)` }))
        ]}
      />
      <MetalPicker apply={(look) => void threeApi.setMaterial([object.id], { ...look, merge: false }).catch((e: Error) => setNote(e.message))} />
      <div className="three-row-buttons">
        <input
          className="input"
          placeholder="Describe it: dark brushed steel"
          value={words}
          maxLength={300}
          onChange={(e) => setWords(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && describe()}
          aria-label="Describe a material in words"
        />
        <button type="button" className="btn" disabled={!words.trim()} onClick={describe} title="Make the material from these words">
          Make
        </button>
      </div>
      <button type="button" className="btn" disabled={busy} onClick={() => void fromPhoto()}>
        <ImageUp size={14} />
        {busy ? 'Making it…' : 'From a photo…'}
      </button>
      {FIELDS.filter((f) => !f.when || f.when(shown)).map((f) => {
        const value = (p as unknown as Record<string, number>)[f.key] ?? 0
        return (
          <Slider
            key={f.key}
            block
            label={f.label}
            value={value}
            min={f.min ?? 0}
            max={f.max ?? 1}
            step={f.step ?? 0.01}
            scale={f.percent ? 100 : 1}
            unit={f.percent ? '%' : f.key === 'anisotropyRotation' ? '°' : f.key === 'thickness' ? ' px' : ''}
            onChange={(v) => setMaterial({ [f.key]: v } as Partial<MaterialData>)}
            onCommit={edit.commit}
          />
        )
      })}
      {object.material && (
        <button type="button" className="btn btn--ghost" onClick={() => sceneEdit(scene, 'Reset material', () => scene.updateObject(object.id, { material: undefined }))}>
          Back to the finish's settings
        </button>
      )}

      <span className="three-section__subtitle">{own.nodes ? 'Nodes' : 'Textures'}</span>
      {own.nodes ? (
        <div className="three-row-buttons">
          <button type="button" className="btn" onClick={() => openNodeEditor(scene, object)}>
            Edit nodes ({own.nodes.nodes.length})
          </button>
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => {
              const next: MaterialData = { ...own }
              delete next.nodes
              sceneEdit(scene, 'Remove material nodes', () => scene.updateObject(object.id, { material: Object.keys(next).length ? next : undefined }))
            }}
          >
            Remove nodes
          </button>
        </div>
      ) : (
        <button type="button" className="btn" onClick={() => openNodeEditor(scene, object)}>
          {textures.length ? 'Edit as nodes' : 'Use nodes'}
        </button>
      )}
      {!own.nodes && textures.map((t, i) => (
        <div key={i} className="three-texture">
          <div className="three-texture__row">
            <Select<TextureKind>
              small
              label="Pattern"
              value={t.kind}
              options={TEXTURE_KINDS.map((k) => ({ value: k.id, label: k.label }))}
              onChange={(kind) => setTextures(textures.map((x, k) => (k === i ? { ...x, kind } : x)), 'Change texture')}
            />
            <Select<TextureChannel>
              small
              label="Changes"
              value={t.channel}
              options={TEXTURE_CHANNELS.map((c) => ({ value: c.id, label: c.label }))}
              onChange={(channel) => setTextures(textures.map((x, k) => (k === i ? { ...x, channel } : x)), 'Change texture')}
            />
            <IconButton small label="Remove texture" onClick={() => setTextures(textures.filter((_, k) => k !== i), 'Remove texture')}>
              <Trash2 size={14} />
            </IconButton>
          </div>
          <Slider block label="Scale" value={t.scale ?? 4} min={0.25} max={64} step={0.25} curve onChange={(scale) => editTexture(i, { scale })} onCommit={edit.commit} />
          <Slider block label="Strength" value={t.strength ?? 1} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(strength) => editTexture(i, { strength })} onCommit={edit.commit} />
        </div>
      ))}
      {!own.nodes && textures.length < 8 && (
        <button
          type="button"
          className="btn"
          onClick={() => setTextures([...textures, { kind: 'noise', channel: 'bump', scale: 6, strength: 0.4 }], 'Add texture')}
        >
          <Plus size={14} />
          Add texture
        </button>
      )}

      <Worked scene={scene} object={object} edit={edit} />
      <RaisedDetail scene={scene} object={object} edit={edit} />

      <span className="three-section__subtitle">Library</span>
      <div className="three-row-buttons">
        <input
          className="input"
          placeholder="Material name"
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && save()}
          aria-label="Name to save this material under"
        />
        <button type="button" className="btn" disabled={!name.trim()} onClick={save}>
          <Save size={14} />
          Save
        </button>
      </div>
      {note && <span className="three-note">{note}</span>}
    </div>
  )
}

/** Any metal in any finish. */
function MetalPicker({ apply }: { apply: (look: { preset: string; metal_finish?: string }) => void }): ReactNode {
  const [metal, setMetal] = useState('')
  const [finish, setFinish] = useState<MetalFinish | ''>('')
  const go = (id: string, f: MetalFinish | ''): void => {
    if (id) apply({ preset: id, ...(f ? { metal_finish: f } : {}) })
  }
  return (
    <div className="three-texture__row">
      <Select<string>
        small
        label="Metal"
        value={metal}
        options={[{ value: '', label: 'Metal…' }, ...METALS.map((m) => ({ value: m.id, label: m.label }))]}
        onChange={(id) => {
          setMetal(id)
          go(id, finish)
        }}
      />
      <Select<MetalFinish | ''>
        small
        label="How the metal is finished"
        value={finish}
        options={[{ value: '', label: 'As it comes' }, ...METAL_FINISHES.map((f) => ({ value: f.id, label: f.label }))]}
        onChange={(f) => {
          setFinish(f)
          go(metal, f)
        }}
      />
    </div>
  )
}

/** The marks work left on the surface (craft.ts), and soft edges. */
function Worked({ scene, object, edit }: { scene: SceneLayer; object: ObjectData; edit: Edit }): ReactNode {
  const size = scene.glassSizeOf(object.id)
  const own = rebaseGlass(object.material ?? {}, size)
  const c = own.craft
  const put = (patch: Partial<MaterialData>): MaterialData => {
    const m: MaterialData = { ...own, ...patch }
    if (!m.craft) delete m.craft
    if (!m.edge) delete m.edge
    return rebaseGlass(m, size)
  }
  const set = (patch: Partial<CraftData>): void => edit.change((s) => s.updateObject(object.id, { material: put({ craft: { ...c!, ...patch } }) }))
  const now = c ? craftNumbers(c, size) : null
  return (
    <>
      <span className="three-section__subtitle">Surface marks</span>
      <Select<CraftKind | ''>
        label="How the surface was worked"
        value={c?.kind ?? ''}
        options={[{ value: '', label: 'None' }, ...CRAFT_KINDS.map((k) => ({ value: k.id, label: k.label }))]}
        onChange={(kind) => {
          // Another kind of work starts from its own size and depth.
          const { size: _size, depth: _depth, ...kept } = c ?? {}
          sceneEdit(scene, 'Change surface marks', () => scene.updateObject(object.id, { material: put({ craft: kind ? { ...kept, kind } : undefined }) }))
        }}
      />
      {c && now && (
        <>
          {c.kind !== 'plain' && (
            <>
              <Slider block label="Mark size" value={now[2]} min={0.05} max={Math.max(20, size * 0.3)} step={0.05} unit=" px" curve onChange={(v) => set({ size: v })} onCommit={edit.commit} />
              <Slider block label="Depth" value={now[3]} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(depth) => set({ depth })} onCommit={edit.commit} />
            </>
          )}
          {(c.kind === 'brushed' || isWeave(c.kind)) && <Slider block label="Direction" value={c.angle ?? 0} min={0} max={180} step={1} unit="°" onChange={(angle) => set({ angle })} onCommit={edit.commit} />}
          <Slider block label="Scratches" value={c.scratches ?? 0} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(scratches) => set({ scratches })} onCommit={edit.commit} />
          <Slider block label="Tarnish" value={c.tarnish ?? 0} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(tarnish) => set({ tarnish })} onCommit={edit.commit} />
          <Slider block label="Heat colours" value={c.heat ?? 0} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(heat) => set({ heat })} onCommit={edit.commit} />
          <button type="button" className="btn" onClick={() => sceneEdit(scene, 'Shuffle surface marks', () => scene.updateObject(object.id, { material: put({ craft: { ...c, seed: Math.floor(Math.random() * 1000) } }) }))}>
            <Shuffle size={14} />
            Shuffle the marks
          </button>
        </>
      )}
      <Slider
        block label="Soft edges" value={own.edge ?? 0} min={0} max={Math.max(4, Math.round(size * 0.05))} step={0.1} unit=" px" curve
        onChange={(edge) => edit.change((s) => s.updateObject(object.id, { material: put({ edge }) }))} onCommit={edit.commit}
      />
      {!!own.edge && <span className="three-note">Soft edges show in path-traced pictures.</span>}
    </>
  )
}

/** Raises the surface by the material's own relief, so bricks and treads have real outlines and shadows. */
function RaisedDetail({ scene, object, edit }: { scene: SceneLayer; object: ObjectData; edit: Edit }): ReactNode {
  // Pixels at the object's size now, as thickness is.
  const size = scene.glassSizeOf(object.id)
  const own = object.material ?? {}
  const d = displacementAt(own, size)
  const info = d ? scene.raisedInfo(object.id) : null
  const working = info?.working === true
  const [, tick] = useReducer((n: number) => n + 1, 0)
  // The finer shape is made in the background: look again until it stands.
  useEffect(() => {
    if (!working) return
    const t = window.setInterval(tick, 300)
    return () => window.clearInterval(t)
  }, [working])

  const withDetail = (next: DisplacementData | undefined): MaterialData | undefined => {
    const m: MaterialData = { ...rebaseGlass(own, size), displacement: next }
    if (!next) delete m.displacement
    const out = rebaseGlass(m, size)
    return Object.keys(out).length ? out : undefined
  }
  const set = (patch: Partial<DisplacementData>): void => {
    const next = { ...d!, ...patch }
    if (next.detail === undefined) delete next.detail
    edit.change((s) => s.updateObject(object.id, { material: withDetail(next) }))
  }
  // A height that shows without taking the shape apart: 2% of the object.
  const start = Math.max(1, Math.round(Math.min(object.size.w, object.size.h) * 0.02))
  const most = Math.max(20, Math.round(Math.max(object.size.w, object.size.h) * 0.25), Math.ceil(d?.amount ?? 0))
  const issues = d ? scene.modifierIssues(object.id).filter((t) => /^Raised detail/.test(t)).map((t) => t.replace(/^Raised detail: t/, 'T')) : []
  return (
    <>
      <span className="three-section__subtitle">Raised detail</span>
      <Toggle
        label="Raise the surface by its relief"
        checked={!!d}
        onChange={(on) => sceneEdit(scene, on ? 'Raise detail' : 'Flatten detail', () => scene.updateObject(object.id, { material: withDetail(on ? { amount: start } : undefined) }))}
      />
      {d && (
        <>
          <Slider block label="Raised height" value={d.amount} min={0.5} max={most} step={0.5} unit=" px" curve onChange={(amount) => set({ amount })} onCommit={edit.commit} />
          <Slider block label="Middle" value={d.mid ?? 0.5} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(mid) => set({ mid })} onCommit={edit.commit} />
          <Toggle
            label="Choose the face size"
            checked={d.detail !== undefined}
            onChange={(on) => {
              set({ detail: on ? Math.max(0.5, Math.round((info?.used ?? 3) * 2) / 2) : undefined })
              edit.commit()
            }}
          />
          {d.detail !== undefined && <Slider block label="Face size" value={d.detail} min={0.5} max={40} step={0.5} unit=" px" curve onChange={(v) => set({ detail: v < 10 ? v : Math.round(v) })} onCommit={edit.commit} />}
          <span className="three-note" aria-live="polite">
            {issues.length ? issues.join(' ') : working ? 'Making the finer shape…' : info ? `${info.triangles.toLocaleString('en')} triangles.` : 'The middle height stays where the surface was.'}
          </span>
        </>
      )}
    </>
  )
}

/** Samples, bounces and denoise for a path-traced layer, with how far it has got. */
export function PathSettings({ scene, rs, edit }: { scene: SceneLayer; rs: RenderSettings; edit: Edit }): ReactNode {
  const [, tick] = useReducer((n: number) => n + 1, 0)
  useEffect(() => scene.onPathProgress(tick), [scene])
  const progress = scene.pathProgress()
  const set = (patch: Partial<RenderSettings>): void => edit.change((s) => s.setRender(patch))
  let status = 'Done'
  if (!scene.canTrace()) status = 'This graphics card can’t path trace; showing the high-quality render.'
  else if (progress?.waiting) status = 'Waiting for another render to finish'
  else if (progress && progress.samples < progress.target) status = `Tracing… ${progress.samples} of ${progress.target} samples`
  return (
    <>
      <Slider block label="Samples" value={rs.samples} min={8} max={4096} step={8} curve onChange={(samples) => set({ samples })} onCommit={edit.commit} />
      <Slider block label="Light bounces" value={rs.bounces ?? 6} min={1} max={16} onChange={(bounces) => set({ bounces })} onCommit={edit.commit} />
      <Slider block label="Shadow softness" value={Math.round(rs.softness)} min={0} max={30} unit="°" onChange={(softness) => set({ softness })} onCommit={edit.commit} />
      <Toggle
        label="Clean up grain when done"
        checked={rs.denoise !== false}
        onChange={(denoise) => sceneEdit(scene, denoise ? 'Turn on denoise' : 'Turn off denoise', () => scene.setRender({ denoise }))}
      />
      <span className="three-note" aria-live="polite">{status}</span>
    </>
  )
}
