import type { ReactNode } from 'react'
import { editor } from '../engine/editor'
import { useEditor } from '../hooks/useEditor'
import { useUi } from '../state/store'
import { ThreePanel, type PanelPart } from '../three/ThreePanel'
import { ColorPanel } from './panels/ColorPanel'
import { HistoryPanel } from './panels/HistoryPanel'
import { LayersPanel } from './panels/LayersPanel'
import { SegmentsPanel } from '../photo/SegmentsPanel'
import { usePhoto } from '../photo/segments'
import { PanelToggle, usePanelCollapsed } from './kit/PanelToggle'
import { MotionPanel, useMotion } from '../motion'
import { EffectsPanel } from '../fx'
import { Place } from '../three/space/Place'
import { useSpace, type SpaceTab } from '../three/space/state'

/** What the scene's panel shows for the selected thing in each tab of the 3D space; in Layout, everything. */
const PANELS: Partial<Record<SpaceTab, PanelPart[]>> = {
  modeling: ['round', 'mesh', 'modifiers', 'pivot'],
  sculpting: ['mesh'],
  uv: ['paint'],
  paint: ['paint'],
  shading: ['look', 'material', 'light', 'lighting'],
  nodes: ['modifiers']
}

export function Dock(): ReactNode {
  useEditor('layers')
  const tab = useUi((s) => s.rightTab)
  const set = useUi((s) => s.set)
  const show3d = editor.activeLayer?.kind === '3d'
  const colorCollapsed = usePanelCollapsed('color')
  const segmentCount = usePhoto((s) => s.segments.length)
  const motionOpen = useMotion((s) => s.open)
  const tabLabel = tab === 'layers' ? 'Layers' : tab === 'effects' ? 'Effects' : tab === 'history' ? 'History' : 'Segments'
  const fxCount = editor.activeLayer?.fx.filter((f) => f.on).length ?? 0
  const space = useSpace((s) => s.open), spaceTab = useSpace((s) => s.tab)
  const colour = (
    <section className="panel" aria-label="Color">
      <div className="panel__header">
        <PanelToggle id="color" title="Color" />
      </div>
      {!colorCollapsed && (
        <div className="panel__body">
          <ColorPanel />
        </div>
      )}
    </section>
  )
  // In the 3D space the scene's own panel is the whole dock.
  if (space) {
    return (
      <aside className="dock" aria-label="Panels">
        {motionOpen && <MotionPanel />}
        {spaceTab === 'paint' && colour}
        <ThreePanel place={spaceTab === 'layout' ? <Place /> : undefined} only={PANELS[spaceTab]} />
      </aside>
    )
  }

  return (
    <aside className="dock" aria-label="Panels">
      {/* While animating, the Motion panel is the one in use, so it leads. */}
      {motionOpen && <MotionPanel />}
      {colour}
      {show3d && <ThreePanel />}
      <section className="panel panel--grow" aria-label={tabLabel}>
        <div className="panel__header">
          <div className="tabs" role="tablist">
            <button type="button" role="tab" className="tabs__tab" aria-selected={tab === 'layers'} onClick={() => set({ rightTab: 'layers' })}>
              Layers
            </button>
            <button type="button" role="tab" className="tabs__tab" aria-selected={tab === 'effects'} onClick={() => set({ rightTab: 'effects' })}>
              Effects
              {fxCount > 0 && <span className="tabs__count">{fxCount}</span>}
            </button>
            <button type="button" role="tab" className="tabs__tab" aria-selected={tab === 'history'} onClick={() => set({ rightTab: 'history' })}>
              History
            </button>
            <button type="button" role="tab" className="tabs__tab" aria-selected={tab === 'segments'} onClick={() => set({ rightTab: 'segments' })}>
              Segments
              {segmentCount > 0 && <span className="tabs__count">{segmentCount}</span>}
            </button>
          </div>
        </div>
        {tab === 'layers' ? <LayersPanel /> : tab === 'effects' ? <EffectsPanel /> : tab === 'history' ? <HistoryPanel /> : <SegmentsPanel />}
      </section>
    </aside>
  )
}
