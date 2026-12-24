// The tabs along the top of the window, the mode menu, and what stands under
// the view in the two node tabs while there are no nodes to show.

import { useEffect, useRef, type ReactNode } from 'react'
import { Check, ChevronDown, Plus } from 'lucide-react'
import { Popover, tooltip, usePopover } from '../../ui/kit'
import { editGeometry } from '../commands'
import { useGeoEditor } from '../geo/open'
import { openNodeEditor, useNodeEditor } from '../NodeEditor'
import { activeScene, selectedNodeId, useThreeTool } from '../state'
import { modeNow } from './modes'
import { useSpace } from './state'
import { goTab, MODES, modesFor, setSpaceMode, TABS } from './tabs'

export function SpaceTabs(): ReactNode {
  const tab = useSpace((s) => s.tab), row = useRef<HTMLDivElement>(null)
  useEffect(() => {
    row.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [tab])
  return (
    <div className="space-tabs" role="tablist" aria-label="Kinds of work" ref={row}>
      {TABS.map((t) => (
        <button key={t.id} type="button" role="tab" className="space-tabs__tab" data-tab={t.id} aria-selected={t.id === tab} onClick={(e) => { goTab(t.id); e.currentTarget.blur() }}>
          {t.label}
        </button>
      ))}
    </div>
  )
}

export function ModeMenu(): ReactNode {
  const pop = usePopover()
  useThreeTool((s) => s.version)
  useThreeTool((s) => s.mode)
  const scene = activeScene(), now = modeNow()
  return (
    <>
      <button ref={pop.anchor} type="button" className="space__add space__mode" data-mode={now} aria-haspopup="menu" aria-expanded={pop.open} onClick={pop.toggle} {...tooltip('What the pointer works on', 'Tab')}>
        {MODES.find((m) => m.id === now)?.label}
        <ChevronDown size={13} />
      </button>
      {pop.open && (
        <Popover anchor={pop.anchor} onClose={pop.close}>
          <div className="space-modes" role="menu" aria-label="Mode">
            {modesFor(scene).map((m) => (
              <button key={m.id} type="button" role="menuitemradio" aria-checked={m.id === now} className="space-modes__item" onClick={() => { pop.close(); setSpaceMode(m.id) }}>
                <Check size={14} style={{ visibility: m.id === now ? 'visible' : 'hidden' }} />
                {m.label}
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  )
}

/** Under the view in Shading and Geometry Nodes, until the selected object has nodes. */
export function SpaceStrip(): ReactNode {
  const tab = useSpace((s) => s.tab)
  useThreeTool((s) => s.version)
  useThreeTool((s) => s.selectedId)
  const taken = useNodeEditor((s) => s.objectId), geo = useGeoEditor((s) => s.objectId)
  if ((tab !== 'shading' && tab !== 'nodes') || taken || geo) return null
  const scene = activeScene(), id = selectedNodeId(), o = id ? scene?.getObject(id) : undefined
  return (
    <section className="space-strip" aria-label={tab === 'shading' ? 'Material nodes' : 'Geometry nodes'}>
      {o && scene ? (
        <>
          <p>{tab === 'shading' ? `${o.name} has a material without nodes.` : `${o.name} has no geometry nodes yet.`}</p>
          <button type="button" className="btn btn--primary" onClick={() => (tab === 'shading' ? openNodeEditor(scene, o) : editGeometry())}>
            <Plus size={14} />
            {tab === 'shading' ? 'Use nodes' : 'New'}
          </button>
        </>
      ) : <p>Click an object to see its nodes.</p>}
    </section>
  )
}
