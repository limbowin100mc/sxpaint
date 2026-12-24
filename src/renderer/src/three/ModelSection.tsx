// The 3D panel's asset library (the built-in kit and saved assets, placed with
// a click), and the import, export and Blender commands behind its buttons.

import { useEffect, useState, type ReactNode } from 'react'
import { Box, Feather, Save, Trash2 } from 'lucide-react'
import { editor } from '../engine/editor'
import { ui } from '../state/store'
import { IconButton, Popover, Slider, Toggle, usePopover } from '../ui/kit'
import { builtinThumb, deleteAsset, listAssets, placeAsset, saveAsset, type AssetEntry } from './assets'
import { blenderRender, blenderStatus, type BlenderStatus } from './blender'
import { EXPORT_FORMATS, FORMAT_LABELS, exportModel, formatFromPath } from './export3d'
import { BLENDER_MODEL_EXTENSIONS, MODEL_EXTENSIONS, importModel, isModelFile } from './import3d'
import { gameVersion } from './game-mesh'
import type { SceneLayer } from './scene-layer'
import { activeScene, allScenes, selectedNodeIds } from './state'

const stem = (): string => editor.name.replace(/\.[^.]+$/, '') || 'Untitled'

export async function importModelWithDialog(): Promise<void> {
  const api = window.sxpaint
  if (!api) return
  const f = await api.openFile([
    { name: '3D models', extensions: [...MODEL_EXTENSIONS, ...BLENDER_MODEL_EXTENSIONS] },
    { name: 'glTF', extensions: ['glb', 'gltf'] },
    { name: 'Blender (needs Blender installed)', extensions: BLENDER_MODEL_EXTENSIONS }
  ])
  if (!f) return
  await importModelFile(f.data, f.name, f.path)
}

/** Imports a model file into the picture, with a note of how it went. */
export async function importModelFile(bytes: Uint8Array, name: string, path?: string): Promise<void> {
  try {
    editor.setTool('3d')
    const out = await importModel({ bytes, name, path })
    const more = out.warnings.length ? ` (${out.warnings[0]}${out.warnings.length > 1 ? `, and ${out.warnings.length - 1} more note${out.warnings.length > 2 ? 's' : ''}` : ''})` : ''
    ui().toast(`Imported ${name}: ${out.parts} part${out.parts === 1 ? '' : 's'}, ${Math.round(out.triangles / 100) / 10}k triangles${more}`)
  } catch (err) {
    ui().toast(`Couldn't import ${name}. ${(err as Error).message}`, 'error')
  }
}

export { isModelFile }

/** The drag type that carries an asset's id from the panel to the canvas. */
export const ASSET_DRAG_TYPE = 'application/x-sxpaint-asset'

/** Places an asset with its middle at a canvas point (a drop from the panel). */
export async function placeAssetAt(id: string, x: number, y: number): Promise<void> {
  try {
    editor.setTool('3d')
    await placeAsset({ asset: id, x, y }, activeScene())
  } catch (err) {
    ui().toast((err as Error).message, 'error')
  }
}

export async function exportModelWithDialog(): Promise<void> {
  const api = window.sxpaint
  const scene = activeScene() ?? allScenes()[0]
  if (!api) return
  if (!scene || !scene.objects.length) {
    ui().toast('There is no 3D layer to export. Add a 3D object first.')
    return
  }
  const blender = await api.blenderInfo()
  const formats = EXPORT_FORMATS.filter((f) => blender || !['fbx', 'blend', 'abc', 'usdc'].includes(f))
  const path = await api.saveDialog(`${stem()}.glb`, formats.map((f) => ({ name: FORMAT_LABELS[f], extensions: [f] })))
  if (!path) return
  const format = formatFromPath(path) ?? 'glb'
  try {
    const name = path.split(/[\\/]/).pop()!
    const out = await exportModel(scene, { format }, name.replace(/\.[^.]+$/, ''))
    await api.writeFile(path, out.bytes)
    for (const extra of out.extra ?? []) await api.writeFile(path.replace(/\.[^.]+$/, `.${extra.ext}`), extra.bytes)
    ui().toast(`Exported ${name} (${out.objects} object${out.objects === 1 ? '' : 's'}, ${out.size} ${out.units} across)`)
  } catch (err) {
    ui().toast(`Couldn't export the 3D model. ${(err as Error).message}`, 'error')
  }
}

/** The game version button: a triangle budget, and the detail goes into textures. */
export function GameVersionButton({ scene }: { scene: SceneLayer }): ReactNode {
  const pop = usePopover()
  const [triangles, setTriangles] = useState(60)
  const [keep, setKeep] = useState(true)
  const [busy, setBusy] = useState<number | null>(null)
  const picked = selectedNodeIds()
  const run = async (): Promise<void> => {
    pop.close()
    setBusy(0)
    try {
      const out = await gameVersion(scene, { triangles: triangles * 1000, keep, ...(picked.length ? { objects: picked } : {}) }, (s) => setBusy(s))
      ui().toast(`Game version: ${out.triangles.from.toLocaleString('en')} triangles down to ${out.triangles.to.toLocaleString('en')}`)
    } catch (err) {
      ui().toast(`Couldn't make a game version. ${(err as Error).message}`, 'error')
    } finally {
      setBusy(null)
    }
  }
  return (
    <>
      <button ref={pop.anchor} type="button" className="btn" disabled={busy !== null} aria-haspopup="dialog" aria-expanded={pop.open} onClick={pop.toggle} title="Fewer triangles for games, with the detail kept in textures">
        <Feather size={14} />
        {busy === null ? 'Game version' : `${Math.round(busy * 100)}%`}
      </button>
      {pop.open && (
        <Popover anchor={pop.anchor} onClose={pop.close}>
          <div className="three-section">
            <span className="three-section__title">{picked.length ? 'Game version of the selection' : 'Game version of this layer'}</span>
            <Slider block label="Triangles" value={triangles} min={1} max={300} curve unit="k" onChange={setTriangles} />
            <Toggle label="Keep the detailed model, hidden" checked={keep} onChange={setKeep} />
            <button type="button" className="btn" onClick={() => void run()}>
              Make it
            </button>
          </div>
        </Popover>
      )}
    </>
  )
}

export async function renderInBlender(scene: SceneLayer | null = activeScene()): Promise<void> {
  if (!scene) return
  ui().toast('Rendering in Blender…')
  try {
    const out = await blenderRender(scene, {})
    ui().toast(`Blender ${out.version} rendered it in ${Math.round(out.ms / 100) / 10} s, on a new layer`)
  } catch (err) {
    ui().toast(`Couldn't render in Blender. ${(err as Error).message}`, 'error')
  }
}

let blenderKnown: BlenderStatus | null = null

/** Blender's status, asked once per session. */
export function useBlender(): BlenderStatus | null {
  const [s, set] = useState<BlenderStatus | null>(blenderKnown)
  useEffect(() => {
    if (blenderKnown) return
    void blenderStatus().then((b) => set((blenderKnown = b)))
  }, [])
  return s
}

export function AssetsSection({ scene }: { scene: SceneLayer }): ReactNode {
  const [assets, setAssets] = useState<AssetEntry[]>([])
  const [query, setQuery] = useState('')
  const [name, setName] = useState('')
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [version, setVersion] = useState(0)
  const picked = selectedNodeIds().filter((id) => scene.hasNode(id) && scene.nodeKind(id) !== 'light')

  useEffect(() => {
    let live = true
    void listAssets(query).then((list) => live && setAssets(list))
    return () => {
      live = false
    }
  }, [query, version])

  // Built-in thumbnails are drawn on first sight, one per frame so the panel stays quick.
  useEffect(() => {
    const todo = assets.filter((a) => a.builtin && !a.thumb && !thumbs[a.id])
    if (!todo.length) return
    const t = window.setTimeout(() => {
      const a = todo[0]
      void builtinThumb(a.id)
        .then((img) => img && setThumbs((m) => ({ ...m, [a.id]: img })))
        .catch(() => {})
    }, 30)
    return () => window.clearTimeout(t)
  }, [assets, thumbs])

  const place = async (a: AssetEntry): Promise<void> => {
    try {
      editor.setTool('3d')
      await placeAsset({ asset: a.id }, scene)
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    }
  }

  const save = async (): Promise<void> => {
    try {
      const saved = await saveAsset(scene, { name, ids: picked.length ? picked : undefined })
      ui().toast(`Saved ${saved.name} to the asset library`)
      setName('')
      setVersion((v) => v + 1)
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    }
  }

  const remove = async (a: AssetEntry): Promise<void> => {
    try {
      await deleteAsset(a.id)
      setVersion((v) => v + 1)
    } catch (err) {
      ui().toast((err as Error).message, 'error')
    }
  }

  return (
    <div className="three-section">
      <span className="three-section__title">Assets</span>
      <input className="input" placeholder="Search assets" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search the asset library" />
      <div className="three-assets">
        {assets.map((a) => {
          const img = a.thumb ?? thumbs[a.id]
          return (
            <div key={a.id} className="three-asset">
              <button
                type="button"
                className="three-asset__tile"
                onClick={() => void place(a)}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData(ASSET_DRAG_TYPE, a.id)
                  e.dataTransfer.effectAllowed = 'copy'
                }}
                aria-label={`Place ${a.name}`}
                title={`${a.name}: click to place, or drag onto the canvas${a.slots.length ? ' (has a logo slot)' : ''}`}
              >
                {img ? <img src={img} alt="" draggable={false} /> : <Box size={22} />}
                <span className="three-asset__name">{a.name}</span>
              </button>
              {!a.builtin && (
                <IconButton small label={`Delete ${a.name}`} onClick={() => void remove(a)} className="three-asset__delete">
                  <Trash2 size={12} />
                </IconButton>
              )}
            </div>
          )
        })}
      </div>
      <div className="three-row-buttons">
        <input
          className="input"
          placeholder={picked.length ? 'Name for the selection' : 'Name for the whole layer'}
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && name.trim() && void save()}
          aria-label="Name to save as an asset"
        />
        <button type="button" className="btn" disabled={!name.trim()} onClick={() => void save()}>
          <Save size={14} />
          Save
        </button>
      </div>
    </div>
  )
}
