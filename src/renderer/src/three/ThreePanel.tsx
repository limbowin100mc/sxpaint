import { useEffect, useRef, type ReactNode } from 'react'
import {
  ChevronDown, ChevronRight, Copy, Download, Eye, EyeOff, Flashlight, Folder, FolderOpen, Group as GroupIcon, Image, Layers2, Lightbulb, Lock,
  LockOpen, Plus, RectangleHorizontal, RotateCcw, Sun, Trash2, Ungroup, Upload, Sparkles, Video, Crosshair
} from 'lucide-react'
import { parseColor, toHex } from '../engine/color'
import { editor } from '../engine/editor'
import { useEditor } from '../hooks/useEditor'
import { ui, useUi } from '../state/store'
import { IconButton, Select, Slider, Toggle, tooltip } from '../ui/kit'
import { whenAtRest } from '../ui/rest'
import { PanelToggle, usePanelCollapsed } from '../ui/kit/PanelToggle'
import { threeApi } from './api'
import { AssetsSection, exportModelWithDialog, GameVersionButton, importModelWithDialog, renderInBlender, useBlender } from './ModelSection'
import { PRESET_NAMES } from './lighting'
import { addLight, newSceneLayer } from './commands'
import type { SceneLayer } from './scene-layer'
import { MaterialSection, PathSettings } from './MaterialSection'
import { PaintSection } from './PaintSection'
import { PowerControl } from './PowerSection'
import { MeshSection } from './MeshSection'
import { BodySection, HingeSlider } from './BodySection'
import { ConstraintSection } from './ConstraintSection'
import { PhysicsSection } from './PhysicsSection'
import { CharacterSection } from './CharacterSection'
import { WorkshopSection } from './WorkshopSection'
import { setStudio } from './studio'
import { isStudio, STUDIO_KINDS } from './studio-light'
import { RigSection } from './RigSection'
import { ModifierStack } from './ModifierStack'
import { ShapeIcon } from './ShapeIcon'
import { activeScene, commitSceneEdit, sceneEdit, selectNode, selectedNodeId, selectedNodeIds, useThreeTool } from './state'
import { deleteSelectedObject, duplicateSelectedObject, groupSelected, ungroupSelected } from './tool'
import {
  DEFAULT_LENS, FINISHES, LIGHT_KINDS, RENDER_QUALITIES, ROUNDABLE, VIEW_TRANSFORMS,
  type Finish, type GroupData, type LightData, type LightKind, type LightingState, type ObjectData, type RenderQuality, type RenderSettings, type ViewTransform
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
  const timer = useRef<(() => void) | null>(null)
  const commit = (): void => {
    timer.current?.()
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
      timer.current?.()
      timer.current = whenAtRest(commit, 700)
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
  const timer = useRef<(() => void) | null>(null)
  const commit = (): void => {
    timer.current?.()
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
      timer.current?.()
      timer.current = whenAtRest(commit, 700)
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

/**
 * Where an object or group turns and scales about, canvas pixels in the frame its
 * position is in. Moving it never moves the node; Alt-drag on the canvas moves it too.
 */
function PivotFields({ scene, id, edit }: { scene: SceneLayer; id: string; edit: ReturnType<typeof useSceneEdit> }): ReactNode {
  const p = scene.pivotPoint(id)
  if (!p) return null
  const set = (axis: 'x' | 'y' | 'z', value: number): void => edit.change((sc) => {
    const now = sc.pivotPoint(id)
    if (now) sc.setPivot(id, { ...now, [axis]: value })
  })
  const moved = scene.getObject(id) ? !!scene.getObject(id)!.pivot : true
  return (
    <>
      <span className="three-section__subtitle">Pivot</span>
      <Slider block label="Pivot X" value={Math.round(p.x)} min={-scene.width / 2} max={scene.width * 1.5} unit=" px" onChange={(x) => set('x', x)} onCommit={edit.commit} />
      <Slider block label="Pivot Y" value={Math.round(p.y)} min={-scene.height / 2} max={scene.height * 1.5} unit=" px" onChange={(y) => set('y', y)} onCommit={edit.commit} />
      <Slider block label="Pivot depth" value={Math.round(p.z)} min={-1000} max={1000} unit=" px" onChange={(z) => set('z', z)} onCommit={edit.commit} />
      {moved && (
        <button type="button" className="btn" onClick={() => sceneEdit(scene, 'Centre pivot', () => scene.setPivot(id, null))} {...hint('Puts the pivot back in the middle. Alt-drag the pivot dot on the canvas to move it.')}>
          <Crosshair size={14} />
          Centre pivot
        </button>
      )}
    </>
  )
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

/** The parts of the panel a tab of the 3D space can ask for on their own. */
export type PanelPart = 'look' | 'round' | 'material' | 'mesh' | 'body' | 'paint' | 'modifiers' | 'pivot' | 'moves' | 'light' | 'lighting' | 'camera'

/** `place`: what the 3D space shows under the list, where the selected thing is and how it is turned. */
export function ThreePanel({ place, only }: { place?: ReactNode; only?: PanelPart[] } = {}): ReactNode {
  const part = (p: PanelPart): boolean => !only || only.includes(p)
  useEditor('layers', 'history', 'tool')
  useThreeTool((s) => s.version)
  useThreeTool((s) => s.selectedId)
  const poseBone = useThreeTool((s) => s.poseBone)
  const threeMode = useThreeTool((s) => s.mode)
  const primary = useUi((s) => s.primary)
  const scene = activeScene()
  const lighting = useLightingEdit(scene)
  const look = useSceneEdit(scene, 'Change 3D object')
  const groupEdit = useSceneEdit(scene, 'Change 3D group')
  const lightEdit = useSceneEdit(scene, 'Change 3D light')
  const render = useSceneEdit(scene, 'Change 3D render')
  const camera = useSceneEdit(scene, 'Move 3D camera')
  const pivotEdit = useSceneEdit(scene, 'Move pivot')
  const mods = useSceneEdit(scene, 'Change modifier')
  const paintEdit = useSceneEdit(scene, 'Change paint layer')
  const collapsed = usePanelCollapsed('3d')
  const blender = useBlender()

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
          <button type="button" className="btn" onClick={() => void importModelWithDialog()} {...hint('Open a GLB, OBJ, STL, PLY, FBX, 3MF or USDZ model (and .blend through Blender)')}>
            <Upload size={14} />
            Import model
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
  // The rig to show: the selected one, the one the picked bone is in, or in Pose mode the first.
  const rigShown = selectedGroup?.bones?.length
    ? selectedGroup
    : (poseBone && scene.getBone(poseBone)?.rig) || (threeMode === 'pose' ? scene.groups.find((g) => g.bones?.length) : undefined) || undefined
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
            {scene.cameras.map((c) => {
              const active = scene.activeCamera === c.id
              const look = (): void => {
                sceneEdit(scene, active ? 'Look through the layer view' : `Look through ${c.name.toLowerCase()}`, () => scene.useCamera(active ? undefined : c.id))
                editor.invalidateOverlay()
              }
              return (
                <div key={c.id} className="three-row" role="treeitem" aria-level={1} aria-selected={false} data-active={active} data-camera={c.id} style={{ paddingLeft: 4 }} onClick={look} {...hint(active ? 'The layer renders through this camera. Click to go back to the layer view.' : 'Click to render through this camera.')}>
                  <span className="three-row__fold" />
                  <Video size={15} />
                  <span className="three-row__name">
                    <span>{c.name}</span>
                    <span className="three-row__meta">shot {c.number}</span>
                  </span>
                  <span className="three-row__actions" onClick={(e) => e.stopPropagation()}>
                    <IconButton label={`Delete ${c.name}`} small onClick={() => threeApi.removeObject(c.id)}>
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

        {place}

        {part('body') && rigShown && <RigSection scene={scene} rig={rigShown} />}
        {part('body') && rigShown && <CharacterSection key={rigShown.id} scene={scene} rig={rigShown} />}

        {part('moves') && selectedGroup && (
          <div className="three-section">
            <span className="three-section__title">{selectedGroup.name}</span>
            {selectedGroup.build && <WorkshopSection key={selectedGroup.id} group={selectedGroup} />}
            <HingeSlider scene={scene} group={selectedGroup} change={(fn) => groupEdit.change(fn)} commit={groupEdit.commit} />
            <Slider block label="Scale" value={selectedGroup.scale} min={0.1} max={4} step={0.01} scale={100} unit="%" curve onChange={(scale) => setGroup({ scale })} onCommit={groupEdit.commit} />
            <Slider block label="Tilt" value={Math.round(selectedGroup.rotation.x / DEG)} min={-180} max={180} unit="°" onChange={(x) => setGroup({ rotation: { ...selectedGroup.rotation, x: x * DEG } })} onCommit={groupEdit.commit} />
            <Slider block label="Turn" value={Math.round(selectedGroup.rotation.y / DEG)} min={-180} max={180} unit="°" onChange={(y) => setGroup({ rotation: { ...selectedGroup.rotation, y: y * DEG } })} onCommit={groupEdit.commit} />
            <Slider block label="Spin" value={Math.round(-selectedGroup.rotation.z / DEG)} min={-180} max={180} unit="°" onChange={(z) => setGroup({ rotation: { ...selectedGroup.rotation, z: -z * DEG } })} onCommit={groupEdit.commit} />
            <PivotFields scene={scene} id={selectedGroup.id} edit={pivotEdit} />
            <ConstraintSection scene={scene} owner={selectedGroup.id} list={selectedGroup.constraints} />
            <PhysicsSection scene={scene} owner={selectedGroup.id} physics={selectedGroup.physics} />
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

        {part('light') && selectedLight && (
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
            <Toggle label="Cast shadows" checked={selectedLight.shadows} onChange={(shadows) => sceneEdit(scene, 'Change 3D light', () => scene.updateLight(selectedLight.id, { shadows }))} />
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
            {part('look') && <>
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
            </>}
            {part('round') && ROUNDABLE.includes(selected.shape) && (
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
            {part('round') && selected.shape === 'doodle' && selected.bevel !== undefined && (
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
            {part('look') && <>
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
            </>}
            {part('material') && <MaterialSection scene={scene} object={selected} edit={look} />}
            {part('mesh') && <MeshSection scene={scene} object={selected} />}
            {part('body') && <BodySection scene={scene} object={selected} />}
            {part('paint') && <PaintSection scene={scene} object={selected} edit={paintEdit} />}
            {part('modifiers') && <ModifierStack scene={scene} object={selected} edit={mods} />}
            {part('pivot') && <PivotFields scene={scene} id={selected.id} edit={pivotEdit} />}
            {part('moves') && <ConstraintSection scene={scene} owner={selected.id} list={selected.constraints} />}
            {part('moves') && <PhysicsSection scene={scene} owner={selected.id} physics={selected.physics} />}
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

        {part('lighting') && <div className="three-section">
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
          <span className="three-section__subtitle">Photo studio</span>
          <div className="three-row-buttons three-row-buttons--wrap">
            {STUDIO_KINDS.map((kind) => (
              <button
                key={kind} type="button" className="btn" disabled={!scene.objects.length}
                // A studio that is already up is hung differently each time it is chosen again.
                onClick={() => setStudio({ layer: scene.layer.id, kind, seed: isStudio(hdri?.path) ? 1 + Math.floor(Math.random() * 99999) : 0 })}
                {...hint(`Put everything in a ${kind} studio: soft lights, a floor, a wall and cameras. Again for other lights.`)}
              >
                {kind.charAt(0).toUpperCase() + kind.slice(1)}
              </button>
            ))}
          </div>
          {hdri ? (
            <>
              <span className="three-hdri" title={isStudio(hdri.path) ? 'Studio light' : hdri.path}>
                <Image size={14} />
                <span>{isStudio(hdri.path) ? 'Studio light' : hdri.path.split(/[\\/]/).pop()}</span>
              </span>
              <Slider block label={isStudio(hdri.path) ? 'Turn lights' : 'HDRI turn'} value={Math.round(hdri.rotation)} min={-180} max={180} unit="°" onChange={(rotation) => lighting.change({ hdri: { ...hdri, rotation } })} onCommit={lighting.commit} />
              <Slider block label={isStudio(hdri.path) ? 'Light strength' : 'HDRI strength'} value={hdri.intensity} min={0} max={4} step={0.01} scale={100} unit="%" onChange={(intensity) => lighting.change({ hdri: { ...hdri, intensity } })} onCommit={lighting.commit} />
              <Toggle label={isStudio(hdri.path) ? 'Show the lights behind the objects' : 'Show the HDRI behind the objects'} checked={hdri.background} onChange={(background) => sceneEdit(scene, 'Change HDRI', () => scene.setLighting({ hdri: { ...hdri, background } }))} />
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
        </div>}

        {part('camera') && <>
        <div className="three-section">
          <span className="three-section__title">Camera</span>
          <label className="field">
            <span className="field__label">View through</span>
            <Select<string>
              label="Camera the layer renders through"
              value={scene.activeCamera ?? ''}
              options={[{ value: '', label: 'Layer view' }, ...scene.cameras.map((c) => ({ value: c.id, label: `${c.name} (shot ${c.number})` }))]}
              onChange={(id) => {
                sceneEdit(scene, id ? `Look through ${scene.getCamera(id)?.name.toLowerCase() ?? 'camera'}` : 'Look through the layer view', () => scene.useCamera(id || undefined))
                editor.invalidateOverlay()
              }}
            />
          </label>
          <div className="three-row-buttons">
            <button
              type="button"
              className="btn"
              onClick={() => {
                sceneEdit(scene, 'Add camera', () => scene.useCamera(scene.addCamera().id))
                editor.invalidateOverlay()
              }}
              {...hint('Saves the view shown now as a camera object and looks through it. Key the Camera channel on the timeline to cut between cameras.')}
            >
              <Video size={14} />
              Add camera
            </button>
            {scene.activeCamera && (
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => {
                  const id = scene.activeCamera!
                  sceneEdit(scene, `Delete ${scene.getCamera(id)?.name.toLowerCase() ?? 'camera'}`, () => scene.removeCamera(id))
                  editor.invalidateOverlay()
                }}
                {...hint('Deletes this camera object; the layer goes back to its own view.')}
              >
                <Trash2 size={14} />
                Delete camera
              </button>
            )}
          </div>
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
          <label className="field">
            <span className="field__label">Quality</span>
            <Select<RenderQuality>
              label="Render quality"
              value={rs.quality}
              options={RENDER_QUALITIES.map((q) => ({ value: q.id, label: q.id === 'high' ? 'High (soft shadows, glow)' : q.id === 'path' ? 'Path traced (real light)' : q.label }))}
              onChange={(quality) => {
                threeApi.setRender({ quality })
                useThreeTool.getState().bump()
              }}
            />
          </label>
          <PowerControl />
          {rs.quality === 'path' && <PathSettings scene={scene} rs={rs} edit={render} />}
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
          {blender?.installed && (
            <button type="button" className="btn" onClick={() => void renderInBlender(scene)} {...hint(`Render this layer in Blender ${blender.version} (Cycles) with the same view and lights, onto a new layer`)}>
              <Sparkles size={14} />
              Render in Blender
            </button>
          )}
        </div>

        <AssetsSection scene={scene} />
        </>}
      </div>}
      {!collapsed && <div className="three-footer">
        <button type="button" className="btn" onClick={() => editor.rasterizeLayer()} {...hint('Turn this 3D layer into a flat 2D layer you can paint on')}>
          <Layers2 size={14} />
          Make 2D
        </button>
        <button type="button" className="btn" onClick={() => void importModelWithDialog()} {...hint('Open a GLB, OBJ, STL, PLY, FBX, 3MF or USDZ model on this layer')}>
          <Upload size={14} />
          Import
        </button>
        <button type="button" className="btn" onClick={() => void exportModelWithDialog()} {...hint('Save the objects as a 3D model: GLB, STL, OBJ, PLY, 3MF, USDZ (FBX and .blend through Blender)')}>
          <Download size={14} />
          Export
        </button>
        <GameVersionButton scene={scene} />
      </div>}
    </section>
  )
}

