import { useEffect, useRef, type ReactNode } from 'react'
import {
  ChevronDown, ChevronRight, Copy, Download, Eye, EyeOff, Flashlight, Folder, FolderOpen, Group as GroupIcon, Image, Layers2, Lightbulb, Lock,
  LockOpen, Plus, RectangleHorizontal, RotateCcw, Sun, Trash2, Ungroup
} from 'lucide-react'
import { parseColor, toHex } from '../engine/color'
import { editor } from '../engine/editor'
import { useEditor } from '../hooks/useEditor'
import { ui, useUi } from '../state/store'
import { IconButton, Select, Slider, Toggle, tooltip } from '../ui/kit'
import { PanelToggle, usePanelCollapsed } from '../ui/kit/PanelToggle'
import { exportGlbWithDialog, threeApi } from './api'
import { PRESET_NAMES } from './lighting'
import { addLight, newSceneLayer } from './commands'
import type { SceneLayer } from './scene-layer'
import { ModifierStack } from './ModifierStack'
import { ShapeIcon } from './ShapeIcon'
import { activeScene, commitSceneEdit, sceneEdit, selectNode, selectedNodeId, selectedNodeIds, useThreeTool } from './state'
import { deleteSelectedObject, duplicateSelectedObject, groupSelected, ungroupSelected } from './tool'
import {
  DEFAULT_LENS, FINISHES, LIGHT_KINDS, ROUNDABLE, VIEW_TRANSFORMS,
  type Finish, type GroupData, type LightData, type LightKind, type LightingState, type ObjectData, type RenderSettings, type ViewTransform
} from './types'
import './three.css'

/** Tooltip for buttons that already show their name as text. */
function hint(text: string): Omit<ReturnType<typeof tooltip>, 'aria-label'> {
  const { 'aria-label': _label, ...rest } = tooltip(text)
  return rest
}

/** Live edits from sliders (an object's look, the render settings), collapsed into one undo step. */
function useSceneEdit(scene: SceneLayer | null, label: string): { change: (mutate: (s: SceneLayer) => void) => void; commit: () => void } {
  const before = useRef<{ scene: SceneLayer; snap: string } | null>(null)
  const timer = useRef<number | null>(null)
  const commit = (): void => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    const b = before.current
    before.current = null
    if (b) commitSceneEdit(b.scene, label, b.snap)
  }
  useEffect(() => commit, [scene])
  return {
    change: (mutate) => {
      if (!scene) return
      if (before.current && before.current.scene !== scene) commit()
      if (!before.current) before.current = { scene, snap: scene.snapshot() }
      mutate(scene)
      useThreeTool.getState().bump()
      if (timer.current) clearTimeout(timer.current)
      timer.current = window.setTimeout(commit, 700)
    },
    commit
  }
}

/** Live lighting edits from sliders, collapsed into one undo step. */
function useLightingEdit(scene: SceneLayer | null): {
  change: (patch: Partial<LightingState>) => void
  commit: () => void
} {
  const before = useRef<{ scene: SceneLayer; snap: string } | null>(null)
  const timer = useRef<number | null>(null)
  const commit = (): void => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    const b = before.current
    before.current = null
    if (b) commitSceneEdit(b.scene, 'Change 3D lighting', b.snap)
  }
  useEffect(() => commit, [scene])
  return {
    change: (patch) => {
      if (!scene) return
      if (before.current && before.current.scene !== scene) commit()
      if (!before.current) before.current = { scene, snap: scene.snapshot() }
      scene.setLighting(patch)
      useThreeTool.getState().bump()
      if (timer.current) clearTimeout(timer.current)
      timer.current = window.setTimeout(commit, 700)
    },
    commit
  }
}

const LIGHT_ICONS: Record<LightKind, typeof Sun> = { point: Lightbulb, spot: Flashlight, area: RectangleHorizontal, sun: Sun }
const DEG = Math.PI / 180

interface OutlineRow {
  id: string
  depth: number
  group?: GroupData
  object?: ObjectData
}

/** The outliner's rows: groups (with their contents, unless folded) then objects, top of the stack first. */
function outline(scene: SceneLayer): OutlineRow[] {
  const rows: OutlineRow[] = []
  const walk = (parent: string | undefined, depth: number): void => {
    const { groups, objects } = scene.childrenOf(parent)
    for (const g of [...groups].reverse()) {
      rows.push({ id: g.id, depth, group: g })
      if (!g.collapsed) walk(g.id, depth + 1)
    }
    for (const o of [...objects].reverse()) rows.push({ id: o.id, depth, object: o })
  }
  walk(undefined, 0)
  return rows
}

/** Picks an .hdr or .exr file and lights the scene with it. */
async function chooseHdri(): Promise<void> {
  const file = await window.sxpaint?.openFile([{ name: 'HDR pictures', extensions: ['hdr', 'exr'] }])
  if (!file) return
  try {
    await threeApi.setHdri({ path: file.path })
  } catch (err) {
    ui().toast((err as Error).message, 'error')
  }
}

export function ThreePanel(): ReactNode {
  useEditor('layers', 'history', 'tool')
  useThreeTool((s) => s.version)
  useThreeTool((s) => s.selectedId)
  const primary = useUi((s) => s.primary)
  const scene = activeScene()
  const lighting = useLightingEdit(scene)
  const look = useSceneEdit(scene, 'Change 3D object')
  const groupEdit = useSceneEdit(scene, 'Change 3D group')
  const lightEdit = useSceneEdit(scene, 'Change 3D light')
  const render = useSceneEdit(scene, 'Change 3D render')
  const camera = useSceneEdit(scene, 'Move 3D camera')
  const mods = useSceneEdit(scene, 'Change modifier')
  const collapsed = usePanelCollapsed('3d')

  if (!scene) {
    return (
      <section className="panel three-panel" aria-label="3D">
        <div className="panel__header">
          <span className="panel__title">3D</span>
        </div>
        <p className="three-empty">The selected layer is 2D. Start a 3D layer to add shapes and doodles you can turn in space.</p>
        <div className="three-footer">
          <button type="button" className="btn" onClick={newSceneLayer}>
            <Plus size={15} />
            New 3D layer
          </button>
        </div>
      </section>
    )
  }

  const selectedId = selectedNodeId()
  const selectedSet = new Set(selectedNodeIds())
  const selected = selectedId ? scene.getObject(selectedId) : undefined
  const selectedGroup = selectedId ? scene.getGroup(selectedId) : undefined
  const selectedLight = selectedId ? scene.getLight(selectedId) : undefined
  const select = (id: string, e?: React.MouseEvent): void => {
    const st = useThreeTool.getState()
    if ((e?.shiftKey || e?.ctrlKey || e?.metaKey) && st.selectedId && st.selectedId !== id) {
      st.set({ picked: st.picked.includes(id) ? st.picked.filter((x) => x !== id) : [...st.picked, id] })
    } else {
      selectNode(id)
    }
    if (editor.tool?.id !== '3d') editor.setTool('3d')
    editor.invalidateOverlay()
  }
  const nameOf = (id: string): string => scene.getObject(id)?.name ?? scene.getGroup(id)?.name ?? scene.getLight(id)?.name ?? '3D object'
  const removeObject = (id: string): void => {
    sceneEdit(scene, `Delete ${nameOf(id).toLowerCase()}`, () => scene.removeNode(id))
    if (!scene.hasNode(useThreeTool.getState().selectedId ?? '')) selectNode(null)
    editor.invalidateOverlay()
  }
  const toggleHidden = (id: string): void => {
    const node = scene.getObject(id) ?? scene.getGroup(id) ?? scene.getLight(id)
    if (!node) return
    const hide = node.visible !== false
    const visible = hide ? false : undefined
    sceneEdit(scene, `${hide ? 'Hide' : 'Show'} ${node.name.toLowerCase()}`, () => {
      if (scene.getObject(id)) scene.updateObject(id, { visible })
      else if (scene.getGroup(id)) scene.updateGroup(id, { visible })
      else scene.updateLight(id, { visible })
    })
    editor.invalidateOverlay()
  }
  const toggleLocked = (id: string): void => {
    const node = scene.getObject(id) ?? scene.getGroup(id)
    if (!node) return
    const locked = node.locked ? undefined : true
    sceneEdit(scene, `${locked ? 'Lock' : 'Unlock'} ${node.name.toLowerCase()}`, () => {
      if (scene.getObject(id)) scene.updateObject(id, { locked })
      else scene.updateGroup(id, { locked })
    })
    editor.invalidateOverlay()
  }
  const toggleFolded = (g: GroupData): void => {
    // Folding is a view of the outliner, not an edit: it doesn't go in the history.
    scene.updateGroup(g.id, { collapsed: g.collapsed ? undefined : true })
    useThreeTool.getState().bump()
  }
  const setGroup = (patch: Partial<GroupData>): void => {
    if (selectedGroup) groupEdit.change((sc) => sc.updateGroup(selectedGroup.id, patch))
  }
  const setLight = (patch: Partial<LightData>): void => {
    if (selectedLight) lightEdit.change((sc) => sc.updateLight(selectedLight.id, patch))
  }
  const v = scene.view
  const hdri = scene.lighting.hdri
  const rows = outline(scene)
  const setObjectColor = (hex: string): void => {
    if (!selected) return
    sceneEdit(scene, 'Change 3D color', () => scene.updateObject(selected.id, { color: hex }))
  }
  const setFinish = (finish: Finish): void => {
    if (!selected) return
    sceneEdit(scene, 'Change 3D finish', () => scene.updateObject(selected.id, { finish }))
  }
  const l = scene.lighting
  const rs = scene.renderSettings
  const setLook = (patch: Partial<ObjectData>): void => {
    if (selected) look.change((s) => s.updateObject(selected.id, patch))
  }
  const setRender = (patch: Partial<RenderSettings>): void => render.change((s) => s.setRender(patch))
  const maxRound = selected ? Math.max(1, Math.round(Math.min(selected.size.w, selected.size.h, selected.size.d) / 2)) : 1

  return (
    <section className="panel three-panel" aria-label="3D scene">
      <div className="panel__header">
        <PanelToggle id="3d" title="3D objects" />
        <IconButton
          label="Insert a shape"
          small
          onClick={() => {
            useThreeTool.getState().set({ mode: 'insert' })
            editor.setTool('3d')
          }}
        >
          <Plus size={15} />
        </IconButton>
      </div>
      {!collapsed && <div className="three-panel__scroll">
        {scene.objects.length === 0 && scene.lights.length === 0 ? (
          <p className="three-empty">This 3D layer is empty. Pick a shape in the options bar and drag on the canvas, or draw a doodle.</p>
        ) : (
          <div className="three-list" role="tree" aria-label="3D objects" aria-multiselectable="true">
            {rows.map(({ id, depth, group, object }) => {
              const node = (group ?? object)!
              const hidden = node.visible === false
              return (
                <div
                  key={id}
                  className="three-row"
                  role="treeitem"
                  aria-level={depth + 1}
                  aria-selected={selectedSet.has(id)}
                  aria-expanded={group ? !group.collapsed : undefined}
                  data-active={id === selectedId}
                  data-picked={id !== selectedId && selectedSet.has(id)}
                  data-hidden={hidden}
                  style={{ paddingLeft: 4 + depth * 14 }}
                  onClick={(e) => select(id, e)}
                >
                  {group ? (
                    <button
                      type="button"
                      className="three-row__fold"
                      aria-label={group.collapsed ? `Unfold ${group.name}` : `Fold ${group.name}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleFolded(group)
                      }}
                    >
                      {group.collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    </button>
                  ) : (
                    <span className="three-row__fold" />
                  )}
                  {group ? group.collapsed ? <Folder size={15} /> : <FolderOpen size={15} /> : <ShapeIcon shape={object!.shape} size={16} />}
                  <span className="three-row__name">
                    {object && <span className="three-row__dot" style={{ background: object.color }} />}
                    <span>{node.name}</span>
                  </span>
                  <span className="three-row__actions">
                    <IconButton label={node.locked ? `Unlock ${node.name}` : `Lock ${node.name}`} small pressed={!!node.locked} className={node.locked ? 'is-on' : undefined} onClick={() => toggleLocked(id)}>
                      {node.locked ? <Lock size={13} /> : <LockOpen size={13} />}
                    </IconButton>
                    <IconButton label={hidden ? `Show ${node.name}` : `Hide ${node.name}`} small pressed={hidden} className={hidden ? 'is-on' : undefined} onClick={() => toggleHidden(id)}>
                      {hidden ? <EyeOff size={14} /> : <Eye size={14} />}
                    </IconButton>
                    <IconButton label={`Delete ${node.name}`} small onClick={() => removeObject(id)}>
                      <Trash2 size={14} />
                    </IconButton>
                  </span>
                </div>
              )
            })}
            {scene.lights.map((l) => {
              const Icon = LIGHT_ICONS[l.kind]
              const hidden = l.visible === false
              return (
                <div
                  key={l.id}
                  className="three-row"
                  role="treeitem"
                  aria-level={1}
                  aria-selected={selectedSet.has(l.id)}
                  data-active={l.id === selectedId}
                  data-hidden={hidden}
                  style={{ paddingLeft: 4 }}
                  onClick={(e) => select(l.id, e)}
                >
                  <span className="three-row__fold" />
                  <Icon size={15} />
                  <span className="three-row__name">
                    <span className="three-row__dot" style={{ background: l.color }} />
                    <span>{l.name}</span>
                  </span>
                  <span className="three-row__actions">
                    <IconButton label={hidden ? `Turn on ${l.name}` : `Turn off ${l.name}`} small pressed={hidden} className={hidden ? 'is-on' : undefined} onClick={() => toggleHidden(l.id)}>
                      {hidden ? <EyeOff size={14} /> : <Eye size={14} />}
                    </IconButton>
                    <IconButton label={`Delete ${l.name}`} small onClick={() => removeObject(l.id)}>
                      <Trash2 size={14} />
                    </IconButton>
                  </span>
                </div>
              )
            })}
          </div>
        )}
        {selectedSet.size > 0 && !selectedLight && (
          <div className="three-row-buttons three-row-buttons--list">
            <button type="button" className="btn" onClick={groupSelected} {...hint('Put the selection in a group that moves and turns as one (Ctrl+G). Shift-click adds to the selection.')}>
              <GroupIcon size={14} />
              Group
            </button>
            {selectedGroup && (
              <button type="button" className="btn" onClick={ungroupSelected} {...hint('Dissolve the group; its contents stay where they are (Ctrl+Shift+G)')}>
                <Ungroup size={14} />
                Ungroup
              </button>
            )}
          </div>
        )}

        {selectedGroup && (
          <div className="three-section">
            <span className="three-section__title">{selectedGroup.name}</span>
            <Slider block label="Scale" value={selectedGroup.scale} min={0.1} max={4} step={0.01} scale={100} unit="%" curve onChange={(scale) => setGroup({ scale })} onCommit={groupEdit.commit} />
            <Slider block label="Tilt" value={Math.round(selectedGroup.rotation.x / DEG)} min={-180} max={180} unit="°" onChange={(x) => setGroup({ rotation: { ...selectedGroup.rotation, x: x * DEG } })} onCommit={groupEdit.commit} />
            <Slider block label="Turn" value={Math.round(selectedGroup.rotation.y / DEG)} min={-180} max={180} unit="°" onChange={(y) => setGroup({ rotation: { ...selectedGroup.rotation, y: y * DEG } })} onCommit={groupEdit.commit} />
            <Slider block label="Spin" value={Math.round(-selectedGroup.rotation.z / DEG)} min={-180} max={180} unit="°" onChange={(z) => setGroup({ rotation: { ...selectedGroup.rotation, z: -z * DEG } })} onCommit={groupEdit.commit} />
            <div className="three-row-buttons">
              <button type="button" className="btn" onClick={duplicateSelectedObject}>
                <Copy size={14} />
                Duplicate
              </button>
              <button type="button" className="btn btn--danger" onClick={deleteSelectedObject}>
                <Trash2 size={14} />
                Delete
              </button>
            </div>
          </div>
        )}

        {selectedLight && (
          <div className="three-section">
            <span className="three-section__title">{selectedLight.name}</span>
            <label className="field">
              <span className="field__label">Kind</span>
              <Select<LightKind>
                label="Light kind"
                value={selectedLight.kind}
                options={LIGHT_KINDS.map((k) => ({ value: k.id, label: k.label }))}
                onChange={(kind) => sceneEdit(scene, 'Change 3D light', () => scene.updateLight(selectedLight.id, { kind }))}
              />
            </label>
            <div className="three-color">
              <span className="three-color__swatch" style={{ background: selectedLight.color }} />
              <button type="button" className="btn" onClick={() => sceneEdit(scene, 'Change light color', () => scene.updateLight(selectedLight.id, { color: toHex(primary) }))}>
                <span className="three-row__dot" style={{ background: toHex(primary) }} />
                Apply primary color
              </button>
            </div>
            <Slider block label="Power" value={selectedLight.power} min={0} max={10} step={0.05} scale={100} unit="%" curve onChange={(power) => setLight({ power })} onCommit={lightEdit.commit} />
            {selectedLight.kind === 'area' ? (
              <>
                <Slider block label="Width" value={Math.round(selectedLight.width)} min={10} max={Math.max(2000, editor.width)} unit="px" curve onChange={(width) => setLight({ width })} onCommit={lightEdit.commit} />
                <Slider block label="Height" value={Math.round(selectedLight.height)} min={10} max={Math.max(2000, editor.height)} unit="px" curve onChange={(height) => setLight({ height })} onCommit={lightEdit.commit} />
              </>
            ) : selectedLight.kind === 'sun' ? (
              <Slider block label="Shadow softness" value={selectedLight.radius} min={0} max={20} step={0.5} unit="°" onChange={(radius) => setLight({ radius })} onCommit={lightEdit.commit} />
            ) : (
              <Slider block label="Size" value={Math.round(selectedLight.radius)} min={0} max={400} unit="px" curve onChange={(radius) => setLight({ radius })} onCommit={lightEdit.commit} />
            )}
            {selectedLight.kind === 'spot' && (
              <>
                <Slider block label="Cone" value={Math.round(selectedLight.angle)} min={1} max={179} unit="°" onChange={(angle) => setLight({ angle })} onCommit={lightEdit.commit} />
                <Slider block label="Edge softness" value={selectedLight.blend} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(blend) => setLight({ blend })} onCommit={lightEdit.commit} />
              </>
            )}
            <Slider
              block
              label="Distance in front"
              value={Math.round(selectedLight.position.z)}
              min={-Math.round(scene.distance)}
              max={Math.round(scene.distance * 1.5)}
              unit="px"
              onChange={(z) => setLight({ position: { ...selectedLight.position, z } })}
              onCommit={lightEdit.commit}
            />
            {selectedLight.kind !== 'area' && (
              <Toggle label="Cast shadows" checked={selectedLight.shadows} onChange={(shadows) => sceneEdit(scene, 'Change 3D light', () => scene.updateLight(selectedLight.id, { shadows }))} />
            )}
            <div className="three-row-buttons">
              <button type="button" className="btn" onClick={duplicateSelectedObject}>
                <Copy size={14} />
                Duplicate
              </button>
              <button type="button" className="btn btn--danger" onClick={deleteSelectedObject}>
                <Trash2 size={14} />
                Delete
              </button>
            </div>
          </div>
        )}

        {selected && (
          <div className="three-section">
            <span className="three-section__title">{selected.name}</span>
            <div className="three-color">
              <button
                type="button"
                className="three-color__swatch"
                style={{ background: selected.color }}
                onClick={() => {
                  const c = parseColor(selected.color)
                  if (c) ui().setPrimary(c)
                }}
                {...tooltip('Use this color as the primary color')}
              />
              <button type="button" className="btn" onClick={() => setObjectColor(toHex(primary))}>
                <span className="three-row__dot" style={{ background: toHex(primary) }} />
                Apply primary color
              </button>
            </div>
            <label className="field">
              <span className="field__label">Finish</span>
              <Select<Finish>
                label="Finish"
                value={selected.finish}
                onChange={setFinish}
                options={FINISHES.map((f) => ({ value: f.id, label: f.label }))}
              />
            </label>
            {ROUNDABLE.includes(selected.shape) && (
              <Slider
                block
                label="Rounded edges"
                value={Math.round(Math.min(selected.round ?? 0, maxRound))}
                min={0}
                max={maxRound}
                unit="px"
                onChange={(round) => setLook({ round })}
                onCommit={look.commit}
              />
            )}
            {selected.shape === 'doodle' && selected.bevel !== undefined && (
              <Slider
                block
                label="Edge size"
                value={Math.round(selected.bevel)}
                min={0}
                max={Math.max(1, Math.round(Math.min(selected.size.w, selected.size.h) / 2))}
                unit="px"
                onChange={(bevel) => setLook({ bevel })}
                onCommit={look.commit}
              />
            )}
            <Slider
              block
              label="Glow"
              value={selected.glow ?? (selected.finish === 'glow' ? 2 : 0)}
              min={0}
              max={6}
              step={0.05}
              scale={100}
              unit="%"
              onChange={(glow) => setLook({ glow })}
              onCommit={look.commit}
            />
            <Slider
              block
              label="Opacity"
              value={selected.opacity ?? 1}
              min={0.05}
              max={1}
              step={0.01}
              scale={100}
              unit="%"
              onChange={(opacity) => setLook({ opacity: opacity >= 0.995 ? undefined : opacity })}
              onCommit={look.commit}
            />
            <ModifierStack scene={scene} object={selected} edit={mods} />
            <div className="three-row-buttons">
              <button type="button" className="btn" onClick={duplicateSelectedObject}>
                <Copy size={14} />
                Duplicate
              </button>
              <button type="button" className="btn btn--danger" onClick={deleteSelectedObject}>
                <Trash2 size={14} />
                Delete
              </button>
            </div>
          </div>
        )}

        <div className="three-section">
          <span className="three-section__title">Lighting</span>
          <Select<string>
            label="Lighting preset"
            value={l.preset}
            onChange={(preset) => sceneEdit(scene, 'Change 3D lighting', () => scene.setLighting({ preset }))}
            options={PRESET_NAMES.map((n) => ({ value: n, label: n }))}
          />
          <Slider
            block
            label="Light direction"
            value={Math.round(l.direction)}
            min={0}
            max={359}
            unit="°"
            onChange={(direction) => lighting.change({ direction })}
            onCommit={lighting.commit}
          />
          <Slider
            block
            label="Brightness"
            value={l.intensity}
            min={0}
            max={2}
            step={0.01}
            scale={100}
            unit="%"
            onChange={(intensity) => lighting.change({ intensity })}
            onCommit={lighting.commit}
          />
          <Toggle
            label="Cast shadows on the canvas"
            checked={l.shadows}
            onChange={(shadows) => sceneEdit(scene, shadows ? 'Turn on 3D shadows' : 'Turn off 3D shadows', () => scene.setLighting({ shadows }))}
          />
          <div className="three-row-buttons three-row-buttons--wrap">
            {LIGHT_KINDS.map((k) => {
              const Icon = LIGHT_ICONS[k.id]
              return (
                <button key={k.id} type="button" className="btn" onClick={() => addLight(k.id)} {...hint(`Add a ${k.label.toLowerCase()} light`)}>
                  <Icon size={14} />
                  {k.label}
                </button>
              )
            })}
          </div>
          {hdri ? (
            <>
              <span className="three-hdri" title={hdri.path}>
                <Image size={14} />
                <span>{hdri.path.split(/[\\/]/).pop()}</span>
              </span>
              <Slider block label="HDRI turn" value={Math.round(hdri.rotation)} min={-180} max={180} unit="°" onChange={(rotation) => lighting.change({ hdri: { ...hdri, rotation } })} onCommit={lighting.commit} />
              <Slider block label="HDRI strength" value={hdri.intensity} min={0} max={4} step={0.01} scale={100} unit="%" onChange={(intensity) => lighting.change({ hdri: { ...hdri, intensity } })} onCommit={lighting.commit} />
              <Toggle label="Show the HDRI behind the objects" checked={hdri.background} onChange={(background) => sceneEdit(scene, 'Change HDRI', () => scene.setLighting({ hdri: { ...hdri, background } }))} />
              <div className="three-row-buttons">
                <button type="button" className="btn" onClick={() => void chooseHdri()}>
                  <Image size={14} />
                  Change HDRI…
                </button>
                <button type="button" className="btn" onClick={() => void threeApi.setHdri(null)}>
                  <Trash2 size={14} />
                  Remove
                </button>
              </div>
            </>
          ) : (
            <button type="button" className="btn" onClick={() => void chooseHdri()} {...hint('Light the scene with an .hdr or .exr picture of real surroundings')}>
              <Image size={14} />
              Light with an HDRI…
            </button>
          )}
        </div>

        <div className="three-section">
          <span className="three-section__title">Camera</span>
          <Slider block label="Lens" value={Math.round(v.lens ?? DEFAULT_LENS)} min={12} max={1000} unit=" mm" curve onChange={(lens) => camera.change((sc) => sc.setView({ lens }))} onCommit={camera.commit} />
          <Slider block label="Zoom" value={v.zoom ?? 1} min={0.25} max={6} step={0.01} scale={100} unit="%" curve onChange={(zoom) => camera.change((sc) => sc.setView({ zoom }))} onCommit={camera.commit} />
          <Slider block label="Roll" value={Math.round(v.roll ?? 0)} min={-180} max={180} unit="°" onChange={(roll) => camera.change((sc) => sc.setView({ roll }))} onCommit={camera.commit} />
          <button type="button" className="btn" onClick={() => { scene.resetView(); useThreeTool.getState().bump(); editor.invalidateOverlay() }} {...hint('Back to the flat canvas view. In 3D view mode, drag to orbit and Shift-drag to pan.')}>
            <RotateCcw size={14} />
            Reset camera
          </button>
        </div>

        <div className="three-section">
          <span className="three-section__title">Render</span>
          <Toggle
            label="High quality (soft shadows, contact shading, glow)"
            checked={rs.quality === 'high'}
            onChange={(on) => sceneEdit(scene, on ? 'Turn on high-quality 3D' : 'Turn off high-quality 3D', () => scene.setRender({ quality: on ? 'high' : 'standard' }))}
          />
          {rs.quality === 'high' && (
            <>
              <Slider block label="Contact shading" value={rs.contact} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(contact) => setRender({ contact })} onCommit={render.commit} />
              <Slider block label="Shadow softness" value={Math.round(rs.softness)} min={0} max={30} unit="°" onChange={(softness) => setRender({ softness })} onCommit={render.commit} />
              <Slider block label="Shadow depth" value={rs.shadow} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(shadow) => setRender({ shadow })} onCommit={render.commit} />
              <Slider block label="Glow halo" value={rs.bloom} min={0} max={3} step={0.01} scale={100} unit="%" onChange={(bloom) => setRender({ bloom })} onCommit={render.commit} />
              <Slider block label="Halo spread" value={rs.bloomRadius} min={0} max={1} step={0.01} scale={100} unit="%" onChange={(bloomRadius) => setRender({ bloomRadius })} onCommit={render.commit} />
              <Slider block label="Smoothness" value={rs.samples} min={8} max={128} step={4} onChange={(samples) => setRender({ samples })} onCommit={render.commit} />
            </>
          )}
          <label className="field">
            <span className="field__label">Color view</span>
            <Select<ViewTransform>
              label="Color view"
              value={rs.view}
              options={VIEW_TRANSFORMS.map((v) => ({ value: v.id, label: v.label }))}
              onChange={(view) => sceneEdit(scene, 'Change 3D color view', () => scene.setRender({ view }))}
            />
          </label>
          <Slider block label="Exposure" value={rs.exposure} min={-4} max={4} step={0.1} unit=" EV" onChange={(exposure) => setRender({ exposure })} onCommit={render.commit} />
        </div>
      </div>}
      {!collapsed && <div className="three-footer">
        <button type="button" className="btn" onClick={() => editor.rasterizeLayer()} {...hint('Turn this 3D layer into a flat 2D layer you can paint on')}>
          <Layers2 size={14} />
          Make 2D
        </button>
        <button type="button" className="btn" onClick={() => void exportGlbWithDialog()} {...hint('Save the objects as a .glb 3D model')}>
          <Download size={14} />
          Export 3D model
        </button>
      </div>}
    </section>
  )
}

