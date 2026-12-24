import type { ReactNode } from 'react'
import { Redo2, Undo2 } from 'lucide-react'
import { editor } from '../engine/editor'
import { useEditor } from '../hooks/useEditor'
import { IconButton, Segmented } from './kit'
import { closeSpace, openSpace } from '../three/space/open'
import { SpaceTabs } from '../three/space/SpaceTabs'
import { useSpace } from '../three/space/state'
import { MenuBar } from './MenuBar'

export function TitleBar(): ReactNode {
  useEditor('doc', 'history')
  const dirty = editor.dirty
  const space = useSpace((s) => s.open)
  return (
    <header className="titlebar" data-platform={window.sxpaint?.platform}>
      <div className="wordmark" aria-label="sxpaint">
        <span className="wordmark__dab" aria-hidden />
        sxpaint
      </div>
      <MenuBar />
      <div className="titlebar__where">
        <Segmented
          ariaLabel="Where to work"
          value={space ? 'space' : 'canvas'}
          options={[{ value: 'canvas', label: 'Canvas' }, { value: 'space', label: '3D space' }]}
          onChange={(v) => (v === 'space' ? openSpace() : closeSpace())}
        />
      </div>
      {space && <SpaceTabs />}
      <div className="titlebar__actions">
        <IconButton label="Undo" shortcut="Ctrl+Z" onClick={() => editor.undo()} disabled={!editor.history.canUndo && !editor.floating}>
          <Undo2 size={16} />
        </IconButton>
        <IconButton label="Redo" shortcut="Ctrl+Y" onClick={() => editor.redo()} disabled={!editor.history.canRedo}>
          <Redo2 size={16} />
        </IconButton>
      </div>
      <div className="titlebar__doc">
        <strong>{editor.name}</strong>
        {dirty && <span aria-label="unsaved changes"> (edited)</span>}
        <span className="num titlebar__size">{`${editor.width} × ${editor.height}`}</span>
      </div>
    </header>
  )
}
