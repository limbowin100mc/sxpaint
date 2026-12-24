// What the 3D space's buttons show and set. The view itself lives in engine.ts.

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { ThreeMode } from '../state'
import type { SpaceLook } from './draw'

export type SpaceTool = 'select' | 'move' | 'turn' | 'size'
/** The tabs along the top: each sets the window up for one kind of work. */
export type SpaceTab = 'layout' | 'modeling' | 'sculpting' | 'uv' | 'paint' | 'shading' | 'nodes'

export interface SpaceState {
  open: boolean
  tab: SpaceTab
  /** The look each tab was last left with. */
  looks: Partial<Record<SpaceTab, SpaceLook>>
  look: SpaceLook
  tool: SpaceTool
  grid: boolean
  /** The object list and settings beside the space. */
  side: boolean
  /** The mode that waits for an object to be clicked. */
  waiting: ThreeMode | false
  /** UV Editing: squares on the models, which show where the flat picture is stretched. */
  squares: boolean
  /** What is being moved and by how much, or what a mode's keys do. */
  status: string
  /** Under the corner: how far the traced picture has got. */
  light: string
  walking: boolean
  camera: boolean
  ortho: boolean
  set(patch: Partial<Omit<SpaceState, 'set'>>): void
}

export const useSpace = create<SpaceState>()(
  persist(
    (set) => ({
      open: false, tab: 'layout', looks: {}, look: 'grey', tool: 'move', grid: true, side: true, waiting: false, squares: false, status: '', light: '', walking: false, camera: false, ortho: false,
      set: (patch) => set(patch)
    }),
    // It opens on the first tab, so the look that comes back is that tab's.
    { name: 'sxpaint-space', version: 1, partialize: (s) => ({ look: s.tab === 'layout' ? s.look : s.looks.layout ?? s.look, looks: s.tab === 'layout' ? { ...s.looks, layout: s.look } : s.looks, tool: s.tool, grid: s.grid, side: s.side }) }
  )
)

export const spaceState = (): SpaceState => useSpace.getState()
