import type { ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { useUi } from '../../state/store'

/** A panel title that collapses its panel; state is remembered per panel id. */
export function PanelToggle({ id, title }: { id: string; title: string }): ReactNode {
  const collapsed = useUi((s) => !!s.collapsed[id])
  const set = useUi((s) => s.set)
  return (
    <button
      type="button"
      className="panel__toggle"
      aria-expanded={!collapsed}
      onClick={() => set({ collapsed: { ...useUi.getState().collapsed, [id]: !collapsed } })}
    >
      <ChevronDown size={14} />
      {title}
    </button>
  )
}

export function usePanelCollapsed(id: string): boolean {
  return useUi((s) => !!s.collapsed[id])
}
