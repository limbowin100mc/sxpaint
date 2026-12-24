// The tabs along the top of the 3D space and the mode menu: what each sets up,
// and which object a mode works on.

import { closeGeoEditor, openGeoEditor } from '../geo/open'
import { meshModes } from '../mesh-tool'
import { closeNodeEditor, openNodeEditor } from '../NodeEditor'
import type { SceneLayer } from '../scene-layer'
import { activeScene, selectNode, selectedNodeId, threeState, type ThreeMode } from '../state'
import type { ObjectData } from '../types'
import { liveSpace } from './engine'
import type { SpaceLook } from './draw'
import { spaceState, type SpaceTab } from './state'

export interface TabInfo {
  id: SpaceTab
  label: string
  mode: ThreeMode
  /** The look it starts with. */
  look: SpaceLook
}

export const TABS: TabInfo[] = [
  { id: 'layout', label: 'Layout', mode: 'select', look: 'grey' },
  { id: 'modeling', label: 'Modeling', mode: 'edit', look: 'grey' },
  { id: 'sculpting', label: 'Sculpting', mode: 'sculpt', look: 'grey' },
  { id: 'uv', label: 'UV Editing', mode: 'edit', look: 'colour' },
  { id: 'paint', label: 'Texture Paint', mode: 'paint', look: 'colour' },
  { id: 'shading', label: 'Shading', mode: 'select', look: 'colour' },
  { id: 'nodes', label: 'Geometry Nodes', mode: 'select', look: 'grey' }
]

export const tabInfo = (id: SpaceTab): TabInfo => TABS.find((t) => t.id === id)!

export const MODES: { id: ThreeMode; label: string }[] = [
  { id: 'select', label: 'Object Mode' },
  { id: 'edit', label: 'Edit Mode' },
  { id: 'sculpt', label: 'Sculpt Mode' },
  { id: 'paint', label: 'Texture Paint' },
  { id: 'weights', label: 'Weight Paint' },
  { id: 'pose', label: 'Pose Mode' }
]

const skinned = (o: ObjectData | undefined): boolean => !!o?.skin

/** The modes that mean something in a scene: posing and weights need a rig. */
export const modesFor = (s: SceneLayer | null): typeof MODES =>
  MODES.filter((m) => (m.id === 'weights' ? !!s?.objects.some(skinned) : m.id === 'pose' ? !!s?.groups.some((g) => g.bones?.length) : true))

/** The object a mode is for: the selected one, the biggest of a selected group, or the only one there is. */
function subject(s: SceneLayer, mode: ThreeMode): string | null {
  const id = selectedNodeId(), fits = (o: ObjectData | undefined): boolean => !!o && !s.isLocked(o.id) && s.isShown(o.id) && (mode !== 'weights' || skinned(o))
  if (id && fits(s.getObject(id))) return id
  const size = (o: string): number => {
    const b = s.shownBox(o)
    return b.isEmpty() ? 0 : b.min.distanceTo(b.max)
  }
  const inside = id && s.getGroup(id) ? s.objects.filter((o) => fits(o) && s.ancestors(o.id).includes(id)) : []
  if (inside.length) return inside.sort((a, b) => size(b.id) - size(a.id))[0].id
  const all = s.objects.filter(fits)
  return all.length === 1 || (mode === 'weights' && all.length) ? all[0].id : null
}

/** Changes what the pointer does to a model. False when it needs an object to be picked first. */
export function setSpaceMode(mode: ThreeMode): boolean {
  const s = activeScene(), st = spaceState()
  if (!s) return false
  liveSpace()?.dropJob()
  meshModes.cancel()
  st.set({ waiting: false, status: '' })
  if (mode === 'select' || mode === 'pose') {
    threeState().set({ mode })
    return true
  }
  const id = subject(s, mode)
  if (!id || (mode === 'edit' && !meshModes.editCache(s, id))) {
    threeState().set({ mode: 'select' })
    if (!id) {
      const locked = selectedNodeId() && s.isLocked(selectedNodeId()!)
      st.set({ waiting: mode, status: locked ? 'That one is locked. Click another object to work on it' : 'Click the object to work on' })
    }
    return false
  }
  if (selectedNodeId() !== id || threeState().picked.length) selectNode(id)
  threeState().set({ mode })
  return true
}

/** Between moving whole objects and the mode the tab is for (or editing). */
export function toggleMode(): void {
  const own = tabInfo(spaceState().tab).mode
  setSpaceMode(threeState().mode === 'select' ? (own === 'select' ? 'edit' : own) : 'select')
}

export function goTab(id: SpaceTab): void {
  const st = spaceState(), to = tabInfo(id)
  st.set({ tab: id, looks: { ...st.looks, [st.tab]: st.look } })
  const look = spaceState().looks[id] ?? to.look
  if (look !== st.look) liveSpace()?.setLook(look)
  setSpaceMode(to.mode)
  if (id === 'shading' || id === 'nodes') followSelection()
  else closeEditors()
  liveSpace()?.ask('scene')
}

/** The next tab along, or the one before. */
export function stepTab(by: number): void {
  const i = TABS.findIndex((t) => t.id === spaceState().tab)
  goTab(TABS[(i + by + TABS.length) % TABS.length].id)
}

export function closeEditors(): void {
  closeNodeEditor()
  closeGeoEditor()
}

function graphStep(o: ObjectData | undefined): string | null {
  return o?.modifiers?.findLast((m) => m.kind === 'nodes')?.id ?? null
}

/** The node editor of the Shading and Geometry Nodes tabs shows the selected object's nodes, if it has any. */
export function followSelection(): void {
  const { tab } = spaceState(), s = activeScene(), id = selectedNodeId(), o = id ? s?.getObject(id) : undefined
  // Elsewhere an editor opened by hand stays as it is.
  if (tab !== 'shading' && tab !== 'nodes') return
  const shade = tab === 'shading' && !!s && !!o?.material?.nodes, step = tab === 'nodes' ? graphStep(o) : null
  if (shade) openNodeEditor(s, o)
  else closeNodeEditor()
  if (step) openGeoEditor(o!.id, step)
  else closeGeoEditor()
}

