import type { ReactNode } from 'react'
import { editor } from '../engine/editor'
import { useEditor } from '../hooks/useEditor'
import { useUi } from '../state/store'
import { ThreePanel } from '../three/ThreePanel'
import { ColorPanel } from './panels/ColorPanel'
import { HistoryPanel } from './panels/HistoryPanel'
import { LayersPanel } from './panels/LayersPanel'
import { PanelToggle, usePanelCollapsed } from './kit/PanelToggle'

export function Dock(): ReactNode {
  useEditor('layers')
  const tab = useUi((s) => s.rightTab)
  const set = useUi((s) => s.set)
  const show3d = editor.activeLayer?.kind === '3d'
  const colorCollapsed = usePanelCollapsed('color')

  return (
    <aside className="dock" aria-label="Panels">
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
      {show3d && <ThreePanel />}
      <section className="panel panel--grow" aria-label={tab === 'layers' ? 'Layers' : 'History'}>
        <div className="panel__header">
          <div className="tabs" role="tablist">
            <button type="button" role="tab" className="tabs__tab" aria-selected={tab === 'layers'} onClick={() => set({ rightTab: 'layers' })}>
              Layers
            </button>
            <button type="button" role="tab" className="tabs__tab" aria-selected={tab === 'history'} onClick={() => set({ rightTab: 'history' })}>
              History
            </button>
          </div>
        </div>
        {tab === 'layers' ? <LayersPanel /> : <HistoryPanel />}
      </section>
    </aside>
  )
}
